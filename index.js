import { join } from "node:path";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { runPluginCommandWithTimeout } from "openclaw/plugin-sdk/run-command";
import { createEngine } from "./src/engine.js";
import { errorText } from "./src/messages.js";
import { createGitHub, createPrivateCheck } from "./src/github.js";
import { createRulesStore } from "./src/rules.js";
import { createCommittedCheck, createRunCheck, createSender, createStateStore, threadSessionKey } from "./src/runtime.js";
import { resolveModel, resolveSettings } from "./src/settings.js";

const PLUGIN_ID = "github-events";
const TICK_MS = 5000;

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "GitHub Events",
  description: "Polls GitHub and starts one agent run per event.",
  register(api) {
    if (api.registrationMode !== "full") return;

    /** @type {AbortController | undefined} */ let abort;
    /** @type {Promise<void> | undefined} */ let loop;

    api.registerService({
      id: "github-events-poller", // unique over all plugins, not only in this one
      reload: { configPrefixes: [`plugins.entries.${PLUGIN_ID}`] },

      async start(ctx) {
        const raw = ctx.config?.plugins?.entries?.[PLUGIN_ID]?.config ?? api.pluginConfig ?? {};
        const settings = resolveSettings(raw, process.env);
        const model = resolveModel(settings.model, ctx.config, settings.agentId);
        const problem = settings.problems.length > 0 ? settings.problems.join("; ")
          : !settings.githubToken ? "no GitHub token. Provide GH_TOKEN in the Gateway environment"
          : !settings.rulesFile?.startsWith("/") ? "rulesFile must be the absolute path of the rules file"
          : settings.allowedRepos.length === 0 ? "allowedRepos is empty, so no rule can be used"
          : model.error ? `model ${model.error}`
          : undefined;
        if (problem) {
          const err = new Error(`${PLUGIN_ID}: ${problem}. Not polling.`);
          ctx.logger.error(err.message);
          ctx.serviceHealth?.reportFailure(err);
          return;
        }

        const dir = join(ctx.stateDir, PLUGIN_ID);
        const github = createGitHub({ token: /** @type {string} */ (settings.githubToken) });
        const isCommitted = createCommittedCheck(async (argv, env) => {
          // The whole environment, so that Git is still found, with the check's own variables on top.
          const res = await runPluginCommandWithTimeout({ argv, timeoutMs: 15_000, env: { ...process.env, ...env } });
          return { code: res.code, stdout: res.stdout };
        });
        const engine = createEngine({
          settings, github, logger: ctx.logger,
          isPrivate: createPrivateCheck(github, { allowInternal: settings.includeInternalRepos }),
          rulesStore: createRulesStore({
            file: /** @type {string} */ (settings.rulesFile), allowedRepos: settings.allowedRepos,
            lastGoodFile: join(dir, "rules.last-good.yml"), logger: ctx.logger,
            ...(settings.requireCommittedRules ? { isCommitted } : {}),
          }),
          store: createStateStore(join(dir, "state.json")),
          send: createSender({ sendBatch: sendDurableMessageBatch, agentId: settings.agentId, config: () => api.runtime.config.current() }),
          sessionKeyFor: (reportTo, messageId) => threadSessionKey(settings.agentId, reportTo, messageId),
          startRun: async ({ sessionKey, message, idempotencyKey }) => {
            const { runId } = await api.runtime.subagent.run({
              sessionKey, message, idempotencyKey, deliver: false,
              ...(model.ref ? { provider: model.ref.provider, model: model.ref.model } : {}),
            });
            return { runId };
          },
          checkRun: createRunCheck(api.runtime.subagent, (sessionKey) =>
            api.runtime.agent.session.getSessionEntryAsync({ agentId: settings.agentId, sessionKey })),
          health: {
            failure: (err) => ctx.serviceHealth?.reportFailure(err),
            ok: () => ctx.serviceHealth?.clearFailure(),
          },
        });

        abort = new AbortController();
        const { signal } = abort;
        const sleep = () => new Promise((resolve) => {
          const timer = setTimeout(done, TICK_MS);
          function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(undefined); }
          signal.addEventListener("abort", done, { once: true });
        });
        loop = (async () => {
          while (!signal.aborted) {
            try {
              await engine.tick();
            } catch (err) {
              ctx.logger.error(`${PLUGIN_ID}: ${errorText(err)}`);
              ctx.serviceHealth?.reportFailure(err instanceof Error ? err : new Error(String(err)));
            }
            await sleep();
          }
        })();
        ctx.logger.info(`${PLUGIN_ID}: running for agent "${settings.agentId}" with rules from ${settings.rulesFile}` +
          (model.ref ? `, on model ${model.ref.provider}/${model.ref.model}` : ""));
      },

      async stop() {
        abort?.abort();
        await loop;
        abort = undefined;
        loop = undefined;
      },
    });
  },
});
