// The texts that are about GitHub: channel messages, pull request comments, and what the agent is told.

import { code, label, link, plain, tag } from "openclaw-events-core";

/**
 * @typedef {import("./sources.js").Candidate} Candidate
 * @typedef {import("./rules.js").Rule["event"]} EventName
 */


/** @param {Candidate} c */
const workflowLine = (c) => `${link(label(c.workflow), c.url)} failed on ${code(c.branch)} in ${plain(c.repo)}`;

/** The first message for a piece of work. @param {Candidate} c */
export function openingMessage(c) {
  const head = tag(c.rule.icon, c.rule.name);
  if (c.event === "workflow_failed") return `${head} ${workflowLine(c)}`;
  if (c.event === "branch_updated") return `${head} ${code(c.branch)} ${link("updated", c.url)} in ${plain(c.repo)}`;
  const by = c.author ? `, by ${plain(c.author, 40)}` : "";
  return `${head} ${link(label(c.label), c.url)}: ${plain(c.title)}${by}`;
}

/** Posted in the thread when more work arrives for the same item. @param {Candidate} c @param {number} round */
export function followUpMessage(c, round) {
  if (c.event === "review_requested") return `Review requested again (round ${round}).`;
  if (c.event === "pr_checks_failed") return `Checks failed again (attempt ${round}).`;
  return `Again: ${workflowLine(c)}`;
}

/** @type {Record<EventName, string>} */
const WHAT = { review_requested: "reviews", workflow_failed: "work", pr_checks_failed: "fixes", branch_updated: "work" };

/**
 * The pull request comment that goes with a pause. Fixed text and numbers only.
 * @param {{ event: EventName, reason: string, marker: string }} comment
 */
export function pauseComment({ event, reason, marker }) {
  return [
    marker,
    `**Automatic ${WHAT[event]} have stopped on this pull request.** ${reason}`,
    "",
    "To continue, ask me in chat or ask a person to take over.",
  ].join("\n");
}

/**
 * What happened, for the agent's task. From GitHub it holds only links and IDs that matched a
 * strict pattern: no title, branch text, author or log line.
 *
 * @param {Candidate} c @param {{ round: number, attempt: number, settings: import("./settings.js").Settings }} run
 */
export function facts(c, { round, attempt, settings }) {
  /** @type {string[]} */ const lines = [];
  if (c.event === "review_requested") {
    lines.push(
      `Your review is requested on ${c.url} (round ${round}, attempt ${attempt}).`,
      "Submit a formal review: `gh pr review`, or the pull request reviews API when it has line comments. A plain comment does not clear the request.",
    );
    if (round >= settings.maxReviewRounds) {
      lines.push(`This is the last automatic round (limit ${settings.maxReviewRounds}). The rule's instructions decide the verdict. If anything blocking is still open, say in your review that a person needs to take over, and list what is open.`);
    }
  } else if (c.event === "pr_checks_failed") {
    lines.push(`Checks failed on ${c.url} at commit ${c.revision} (run ${round} of ${settings.maxFixAttempts} for this pull request, attempt ${attempt}).`);
  } else if (c.event === "workflow_failed") {
    lines.push(`Failed workflow runs, oldest first (attempt ${attempt}):`, ...(c.links ?? []).map((l) => `- ${l}`));
  } else {
    lines.push(`A watched branch moved (attempt ${attempt}). Changes: ${c.url}`);
  }
  return lines;
}
