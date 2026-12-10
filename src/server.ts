// npm run server [-- <profile.md>]
// Starts the WhatsApp webhook server. SEND_MODE=dry-run (the default) never contacts Meta.
// Settings: .env (see .env.example). Storage: data/lead-handler.db. Logs (codes only) go to stderr.
import { readFileSync } from "node:fs";
import { config } from "dotenv";
import { DEFAULT_PROMPT } from "./classify.js";
import { HubSpotApi, HubSpotSync, loadHubSpotConfig, type CrmSync } from "./hubspot.js";
import { createLlm, describeFailure, logLine, stderrLogger, type Llm } from "./llm.js";
import { Store } from "./store.js";
import { MetaCloudAdapter } from "./transport.js";
import { createWebhookServer, LeadApp, loadServerConfig } from "./webhook.js";

config({ quiet: true });
const DEFAULT_PROFILE = "profiles/example-photographer.md";
const DAY_MS = 86_400_000;

function main(): void {
  const log = stderrLogger;
  let settings: ReturnType<typeof loadServerConfig>;
  let hubspot: ReturnType<typeof loadHubSpotConfig>;
  let profile: string;
  let template: string;
  const profilePath = process.argv[2] ?? DEFAULT_PROFILE;
  try {
    settings = loadServerConfig();
    hubspot = loadHubSpotConfig();
    profile = readFileSync(profilePath, "utf8");
    template = readFileSync(DEFAULT_PROMPT, "utf8");
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
    return;
  }

  let llm: Llm | undefined;
  try {
    llm = createLlm(log);
  } catch (err) {
    // Every message will be handed to the owner with this reason until it's fixed.
    logLine(log, "server", { warning: describeFailure(err).code });
  }

  // Without it, queue items are only visible with npm run queue.
  if (!settings.ownerNumber) logLine(log, "server", { warning: "owner_not_configured" });

  const store = new Store();
  const transport = new MetaCloudAdapter(settings, log);
  // Only live: in dry-run, simulator customers would end up in the real CRM.
  let crm: CrmSync | undefined;
  let hubspotState = "off";
  if (hubspot.enabled && settings.sendMode !== "live") hubspotState = "off_dry_run";
  else if (hubspot.enabled) {
    crm = new HubSpotSync({ crm: new HubSpotApi(hubspot.token!), store, profile, log, pipeline: hubspot.pipeline, dealStage: hubspot.dealStage });
    hubspotState = "on";
  }
  let app: LeadApp;
  try {
    app = new LeadApp({ store, transport, profile, template, burstWaitMs: settings.burstWaitMs, log, sendMode: settings.sendMode, autoReply: settings.autoReply, ownerFyi: settings.ownerFyi, ownerFyiDetail: settings.ownerFyiDetail, llm, ownerNumber: settings.ownerNumber, crm });
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
    return;
  }

  app.cleanup(settings.retentionDays);
  setInterval(() => app.cleanup(settings.retentionDays), DAY_MS).unref();
  const resumed = app.resume();

  const server = createWebhookServer(app, transport, { verifyToken: settings.verifyToken, log });
  server.listen(settings.port, () => {
    logLine(log, "server", { event: "listening", port: settings.port, send_mode: settings.sendMode, auto_reply: settings.autoReply, owner_fyi: settings.ownerFyi, owner_fyi_detail: settings.ownerFyiDetail, burst_wait_s: settings.burstWaitMs / 1000, owner: settings.ownerNumber ? "configured" : "none", hubspot: hubspotState, resumed });
  });

  const stop = () => {
    logLine(log, "server", { event: "stopping" });
    server.close();
    void app.idle().finally(() => {
      store.close();
      process.exit(0);
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main();
