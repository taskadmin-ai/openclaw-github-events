import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { runPluginCommandWithTimeout } from "openclaw/plugin-sdk/run-command";
import { createEventsService } from "openclaw-events-core";
import { createGitHubAdapter } from "./src/adapter.js";
import { createGitHub, createPrivateCheck } from "./src/github.js";
import { parseRules } from "./src/rules.js";
import { requireSettings } from "./src/settings.js";

const PLUGIN_ID = "github-events";

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "GitHub Events",
  description: "Polls GitHub and starts one agent run per event.",
  register(api) {
    if (api.registrationMode !== "full") return;
    api.registerService(createEventsService({
      id: PLUGIN_ID, api,
      sdk: { sendDurableMessageBatch, runPluginCommandWithTimeout },
      resolve: requireSettings,
      parse: (source, settings) => parseRules(source, settings.allowedRepos),
      createAdapter({ settings, signal, logger }) {
        const github = createGitHub({ token: settings.githubToken ?? "", signal });
        const say = (/** @type {string} */ m) => `${PLUGIN_ID}: ${m}`;
        return createGitHubAdapter({
          github, settings, isPrivate: createPrivateCheck(github, { allowInternal: settings.includeInternalRepos }),
          logger: { info: (m) => logger.info(say(m)), warn: (m) => logger.warn(say(m)) },
        });
      },
    }));
  },
});
