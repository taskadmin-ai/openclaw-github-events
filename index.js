import { join } from "node:path";
import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { runPluginCommandWithTimeout } from "openclaw/plugin-sdk/run-command";
import { createEngine } from "./src/engine.js";
import { errorText } from "./src/messages.js";
import { createGitHub, createPrivateCheck } from "./src/github.js";
import { createRulesStore } from "./src/rules.js";
import { createCommittedCheck, createPoller, createRunCheck, createSender, createStateStore, threadSessionKey } from "./src/runtime.js";
import { resolveModel, resolveSettings } from "./src/settings.js";

const PLUGIN_ID = "github-events";
const TICK_MS = 5000;

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "GitHub Events",
  description: "Polls GitHub and starts one agent run per event.",
  register(api) {
    if (api.registrationMode !== "full") return;

    /** @type {ReturnType<typeof createPoller> | undefined} */ let poller;
    /** The engine's last look at its runs, for `stop()`. @type {(() => Promise<void>) | undefined} */ let lastLook;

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
        /** @type {{ tick(): Promise<void>, lastLook(): Promise<void> } | undefined} */ let engine;
        const loop = createPoller({
          everyMs: TICK_MS,
          pass: async () => { await engine?.tick(); },
          onError: (err) => {
            ctx.logger.error(`${PLUGIN_ID}: ${errorText(err)}`);
            ctx.serviceHealth?.reportFailure(err instanceof Error ? err : new Error(String(err)));
          },
        });
        const github = createGitHub({ token: /** @type {string} */ (settings.githubToken), signal: loop.signal });
        const isCommitted = createCommittedCheck(async (argv, env) => {
          // The whole environment, so that Git is still found, with the check's own variables on top.
          const res = await runPluginCommandWithTimeout({ argv, timeoutMs: 15_000, env: { ...process.env, ...env } });
          return { code: res.code, stdout: res.stdout };
        });
        engine = createEngine({
          settings, github, logger: ctx.logger, stopping: () => loop.signal.aborted,
          hostStartedAt: Math.floor(performance.timeOrigin), // the plugin runs in the Gateway's own process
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

        const running = engine;
        lastLook = () => running.lastLook().catch((err) => ctx.logger.warn(`${PLUGIN_ID}: could not take a last look at the runs: ${errorText(err)}`));
        poller = loop;
        loop.start();
        ctx.logger.info(`${PLUGIN_ID}: running for agent "${settings.agentId}" with rules from ${settings.rulesFile}` +
          (model.ref ? `, on model ${model.ref.provider}/${model.ref.model}` : ""));
      },

      async stop() {
        const stopped = poller;
        const look = lastLook;
        poller = undefined;
        lastLook = undefined;
        await stopped?.stop();
        // After the last pass, so that the two never write at the same time. And from here, not
        // from a pass: the Gateway still answers what a service asks while it is being stopped.
        await look?.();
      },
    });
  },
});
