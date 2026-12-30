// The parts that talk to OpenClaw: sending, sessions, runs, and files.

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
        last = text;
        return value && typeof value === "object" && value.version === 1 ? value : {};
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

/**
 * True when Git tracks the file and it has no local changes, so what is loaded is what was
 * committed. `run` runs a command and returns its exit code and output.
 *
 * @param {(argv: string[]) => Promise<{ code: number | null, stdout: string }>} run
 */
export function createCommittedCheck(run) {
  /** @param {string} file */
  return async function isCommitted(file) {
    /** @param {...string} args */
    const git = (...args) => run(["git", "-C", dirname(file), ...args]);
    const tracked = await git("ls-files", "--error-unmatch", "--", basename(file));
    if (tracked.code !== 0) return false;
    const status = await git("status", "--porcelain", "--", basename(file));
    return status.code === 0 && status.stdout.trim() === "";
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
  /** @param {{ runId: string, sessionKey: string }} run @returns {Promise<"running" | "ok" | "error" | "unknown">} */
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
      return "running";
    }
    if (res.status === "pending" || (res.status === "timeout" && res.endedAt == null)) return "running";
    current.delete(runId);
    if (res.status === "ok") return "ok";
    return res.status === "error" || res.status === "timeout" ? "error" : "unknown";
  };
}
