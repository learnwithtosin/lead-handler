// npm run hubspot:setup
// One-time HubSpot setup (Stage 6), run by hand: creates the two contact properties the sync uses (lead_bucket and
// the unique whatsapp_number) and checks Lead status options and the deal pipeline/stage. Changes nothing else.
// Calls HubSpot with HUBSPOT_TOKEN from .env. Safe to run again: existing properties are left as they are.
import { config } from "dotenv";
import { BUCKETS, HubSpotApi, HubSpotError, LEAD_STATUS, loadHubSpotConfig, PROP, type HubSpotConfig } from "./hubspot.js";

type Api = Pick<HubSpotApi, "request">;

const LABELS: Record<string, string> = { hot: "Hot", warm: "Warm", lukewarm: "Lukewarm", cold: "Cold", not_interested: "Not interested" };

const PROPERTIES = [
  {
    name: PROP.bucket,
    label: "Lead bucket",
    description: "Set by lead-handler from the WhatsApp conversation.",
    groupName: "contactinformation",
    type: "enumeration",
    fieldType: "select",
    options: BUCKETS.map((b, i) => ({ label: LABELS[b], value: b, displayOrder: i })),
  },
  {
    name: PROP.whatsapp,
    label: "WhatsApp number",
    description: "Set by lead-handler (digits, with country code). Used to find the contact again.",
    groupName: "contactinformation",
    type: "string",
    fieldType: "text",
    hasUniqueValue: true,
  },
];

/** Returns true if everything the sync needs is in place. */
export async function runSetup(api: Api, cfg: Pick<HubSpotConfig, "pipeline" | "dealStage">, print: (line: string) => void): Promise<boolean> {
  let ok = true;
  const fail = (line: string) => {
    ok = false;
    print(`❌ ${line}`);
  };
  const why = (err: unknown) => {
    const code = err instanceof HubSpotError ? err.code : "error";
    if (code === "401") return "the token was refused. Check HUBSPOT_TOKEN.";
    if (code === "403") return "the key is missing a scope (see SPEC.md, HubSpot sync).";
    return `HubSpot answered ${code}.`;
  };

  for (const prop of PROPERTIES) {
    try {
      await api.request("POST", "/crm/v3/properties/contacts", prop);
      print(`✅ Created contact property "${prop.label}" (${prop.name}).`);
    } catch (err) {
      if (err instanceof HubSpotError && err.code === "409") print(`✅ Contact property "${prop.label}" (${prop.name}) already exists.`);
      else fail(`Couldn't create "${prop.label}": ${why(err)}`);
    }
  }

  try {
    const leadStatus = await api.request("GET", "/crm/v3/properties/contacts/hs_lead_status");
    const have = new Set<string>((leadStatus?.options ?? []).map((o: { value: string }) => o.value));
    const missing = Object.entries(LEAD_STATUS).filter(([, v]) => !have.has(v));
    if (missing.length) fail(`Lead status is missing ${missing.map(([b, v]) => `${v} (for ${b})`).join(", ")}. Add these options in Settings > Properties > Lead status.`);
    else print("✅ Lead status has every option the sync uses.");
  } catch (err) {
    fail(`Couldn't read Lead status: ${why(err)}`);
  }

  try {
    const pipelines: { id: string; label: string; stages: { id: string; label: string }[] }[] = (await api.request("GET", "/crm/v3/pipelines/deals"))?.results ?? [];
    const pipeline = pipelines.find((p) => p.id === cfg.pipeline);
    if (!pipeline) {
      fail(`No deal pipeline with ID "${cfg.pipeline}". Set HUBSPOT_PIPELINE to one of: ${pipelines.map((p) => `${p.id} (${p.label})`).join(", ") || "none found"}.`);
    } else {
      const stage = pipeline.stages.find((s) => s.id === cfg.dealStage);
      if (stage) print(`✅ Hot leads will get a deal in "${pipeline.label}" at stage "${stage.label}".`);
      else fail(`Pipeline "${pipeline.label}" has no stage "${cfg.dealStage}". Set HUBSPOT_DEAL_STAGE to one of: ${pipeline.stages.map((s) => `${s.id} (${s.label})`).join(", ")}.`);
    }
  } catch (err) {
    fail(`Couldn't read deal pipelines: ${why(err)}`);
  }

  print(ok ? "All set. Turn it on with HUBSPOT_SYNC=on (it only syncs when SEND_MODE=live)." : "Fix the ❌ lines above, then run this again.");
  print("Reminder: deal amounts are sent in NGN. Your HubSpot company currency should be NGN (Settings > Account defaults > Currency).");
  return ok;
}

async function main(): Promise<void> {
  config({ quiet: true });
  const cfg = loadHubSpotConfig({ ...process.env, HUBSPOT_SYNC: "off" });
  if (!cfg.token) {
    console.error("Set HUBSPOT_TOKEN in .env first (your HubSpot service key).");
    process.exitCode = 1;
    return;
  }
  process.exitCode = (await runSetup(new HubSpotApi(cfg.token), cfg, (l) => console.log(l))) ? 0 : 1;
}

if (process.argv[1]?.endsWith("hubspot-setup.ts")) void main();
