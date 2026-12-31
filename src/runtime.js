// The parts that talk to OpenClaw: sending, sessions, runs, and files.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { errorText } from "./messages.js";

/**
 * The session a chat thread uses for replies. Running the work in that same session means a
 * person who answers in the thread talks to the session that did the work. A Discord thread
 * created from a message has that message's ID, and a Slack thread is named by its first
 * message, so both are known as soon as the opening message is posted.
 *
 * @param {string} agentId @param {{ channel: string, id: string }} reportTo @param {string} messageId
 */
export function threadSessionKey(agentId, reportTo, messageId) {
  return reportTo.channel === "discord"
    ? `agent:${agentId}:discord:channel:${messageId}`
    : `agent:${agentId}:${reportTo.channel}:channel:${reportTo.id.toLowerCase()}:thread:${messageId}`;
}

/** The state file. Written whole and swapped in, and only when something changed. @param {string} file */
export function createStateStore(file) {
  let last = "";
  return {
    async load() {
      try {
        const text = await readFile(file, "utf8");
        const value = JSON.parse(text);
        // A file of another version, or one that is no state at all, is not an empty one:
        // taking it for empty would overwrite it on the next save.
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("it does not hold a state");
        if (value.version !== 1) throw new Error(`it is of version ${JSON.stringify(value.version)}, and this plugin reads version 1`);
        last = text;
        return value;
      } catch (err) {
        if (err instanceof Error && /** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return {};
        // Starting over would repeat work and messages, so a damaged file stops the plugin.
        throw new Error(`the state file cannot be used (${errorText(err)}). Repair or remove ${file}`);
      }
    },
    /** @param {unknown} state */
    async save(state) {
      const text = JSON.stringify(state, null, 1);
      if (text === last) return;
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, text, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      last = text;
    },
  };
}

/** What Git gets for a lookup, so that it cannot become a fetch. See `createCommittedCheck`. */
const GIT_LOOKUP_ENV = { GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" };

/** The ID Git gives a file with this content. @param {Uint8Array} bytes @param {"sha1" | "sha256"} algorithm */
const blobId = (bytes, algorithm) => createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * True when the bytes that were read are what the last commit holds for this file, so what
 * is loaded is what was committed. `run` runs a command and returns its exit code and output.
 *
 * Git is only asked to look one object up. `git status` and `git ls-files` would also run
 * programs that the checkout's own config names (a file system monitor, content filters),
 * and whoever can write the checkout can write that config.
 *
 * A lookup can still turn into a fetch: when an object is missing and the checkout names a
 * remote to get it from, Git starts whatever program that remote's transport uses. A
 * `protocol.allow` setting on the command line does not stop that, because the checkout can
 * hold a more specific `protocol.<name>.allow`. Two environment variables do, and no config
 * overrides them: `GIT_ALLOW_PROTOCOL` set to nothing allows no transport, and
 * `GIT_NO_LAZY_FETCH` stops the fetch of a missing object before it starts. Older Git
 * versions only know the first, so both are set. `run` has to pass them on.
 *
 * The content is compared byte for byte. A checkout that converts line ends on the way out
 * does not pass.
 *
 * @param {(argv: string[], env: Record<string, string>) => Promise<{ code: number | null, stdout: string }>} run
 *   runs a command with these variables added to its environment
 */
export function createCommittedCheck(run) {
  /** @param {string} file @param {Uint8Array} bytes the content that was read and will be used */
  return async function isCommitted(file, bytes) {
    const res = await run([
      "git", "-c", "protocol.allow=never", "-C", dirname(file),
      "rev-parse", "--verify", "--quiet", `HEAD:./${basename(file)}`,
    ], GIT_LOOKUP_ENV);
    const committed = res.stdout.trim();
    if (res.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(committed)) return false;
    return committed === blobId(bytes, committed.length === 64 ? "sha256" : "sha1");
  };
}

/**
 * Send one message and return its platform ID.
 *
 * @param {{ sendBatch: (params: any) => Promise<any>, agentId: string, config: () => any }} deps
 */
export function createSender({ sendBatch, agentId, config }) {
  /** @param {{ channel: string, target: string, text: string, threadId?: string }} message */
  return async function send({ channel, target, text, threadId }) {
    const result = await sendBatch({
      cfg: config(), channel, to: target, payloads: [{ text }], session: { agentId }, ...(threadId ? { threadId } : {}),
    });
    const messageId = result?.receipt?.primaryPlatformMessageId ?? result?.results?.[0]?.messageId;
    if ((result?.status === "sent" || result?.status === "partial_failed") && messageId) return { messageId: String(messageId) };
    throw new Error(`the ${channel} message was not sent (${result?.status ?? "no result"}${result?.error ? `: ${result.error?.message ?? result.error}` : result?.reason ? `: ${result.reason}` : ""})`);
  };
}

/**
 * Whether a run is over. A run that waits for its own subagents reports "yielded" and
 * goes on under another ID, so that one is followed.
 *
 * @param {any} subagent `api.runtime.subagent` @param {(sessionKey: string) => Promise<any>} getSession
 */
export function createRunCheck(subagent, getSession) {
  /** @type {Map<string, string>} */
  const current = new Map();
  /** @param {{ runId: string, sessionKey: string }} run @returns {Promise<"running" | "yielded" | "ok" | "error" | "unknown">} */
  return async function checkRun({ runId, sessionKey }) {
    const id = current.get(runId) ?? runId;
    const res = await subagent.waitForRun({ runId: id, timeoutMs: 500 });
    if (!res || res.missingScope) return "unknown";
    if (res.yielded) {
      const entry = await getSession(sessionKey);
      const next = entry?.sessionId
        ? await subagent.getCurrentExecution?.({ sessionKey, sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision ?? null, taskRunId: runId })
        : undefined;
      if (next?.runId && next.runId !== id) current.set(runId, next.runId);
      return "yielded"; // still at work, and the engine remembers that it went on under another ID
    }
    if (res.status === "pending" || (res.status === "timeout" && res.endedAt == null)) return "running";
    current.delete(runId);
    if (res.status === "ok") return "ok";
    return res.status === "error" || res.status === "timeout" ? "error" : "unknown";
  };
}

/**
 * How a run from before a restart of the Gateway ended. The Gateway has forgotten the run, but
 * its session has not: the last assistant message carries the ID of the run that wrote it and
 * the reason it stopped. True only when that message is the last one of an assistant in the
 * session, belongs to this run, and stopped by itself. Anything else, also a session without
 * the ID, is "not known to have ended well", and the run is tried again. Throws while the
 * Gateway cannot say, which it cannot while it starts.
 *
 * @param {any} subagent `api.runtime.subagent`
 */
export function createEndCheck(subagent) {
  /** @param {{ runId: string, sessionKey: string }} run */
  return async function endedWell({ runId, sessionKey }) {
    const answer = await subagent.getSessionMessages({ sessionKey, limit: 50 });
    if (!Array.isArray(answer?.messages)) throw new Error("the session returned no list of messages");
    const last = answer.messages.findLast((/** @type {any} */ m) => m?.role === "assistant");
    return last?.__openclaw?.runId === runId && last.stopReason === "stop";
  };
}

/**
 * Waits, and ends at once when the signal is aborted. Also when it already is: a listener
 * that is added to a signal after it was aborted is never called.
 *
 * @param {number} ms @param {AbortSignal} signal
 */
function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined);
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve(undefined);
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Runs `pass` again and again, with a pause in between, until it is stopped. The Gateway
 * gives a service a few seconds to stop, so `stop()` must not wait out a pause, and a pass
 * has to end soon after `signal` is aborted: that is the pass's own part, see the engine.
 *
 * @param {{ pass: () => Promise<void>, everyMs: number, onError: (err: unknown) => void }} options
 */
export function createPoller({ pass, everyMs, onError }) {
  const controller = new AbortController();
  const { signal } = controller;
  /** @type {Promise<void> | undefined} */ let running;
  return {
    /** Aborted as soon as `stop()` is called. */
    signal,
    start() {
      running ??= (async () => {
        while (!signal.aborted) {
          try {
            await pass();
          } catch (err) {
            onError(err);
          }
          await pause(everyMs, signal);
        }
      })();
    },
    /** Ends the loop and waits for the pass that is running, if one is. */
    async stop() {
      controller.abort();
      await running;
    },
  };
}
