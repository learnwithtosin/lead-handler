// npm run queue
// Prints the owner queue: leads the owner should reply to, drafts waiting for approval, and replies that need a template.
// Shows names and numbers, because the owner needs them to reply. This is terminal output for the owner, not a log.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DEFAULT_DB, Store, type QueueRow } from "./store.js";

const LABELS: Record<QueueRow["kind"], string> = {
  handoff: "HANDOFF: please reply yourself",
  draft: "DRAFT TO APPROVE",
  needs_template: "NEEDS A TEMPLATE (24-hour window closed)",
};

export function formatQueue(rows: QueueRow[]): string {
  if (!rows.length) return "Owner queue is empty.";
  const out = [`Owner queue: ${rows.length} open`];
  for (const r of rows) {
    out.push("");
    out.push(`#${r.id}  ${r.created_at.slice(0, 16).replace("T", " ")} UTC  ${LABELS[r.kind]} (${r.code})`);
    out.push(`  Customer: ${r.name ?? "(no name)"}, +${r.wa_id}`);
    out.push(`  Why: ${r.reason}`);
    if (r.bucket) out.push(`  Bucket: ${r.bucket}`);
    if (r.next_step) out.push(`  Next step: ${r.next_step}`);
    const flags = JSON.parse(r.flags) as string[];
    if (flags.length) {
      out.push("  CHECK THESE:");
      for (const f of flags) out.push(`    - ${f}`);
    }
    if (r.draft) out.push(`  ${flags.length ? "Draft (did NOT pass the checks, context only)" : "Draft"}: ${r.draft}`);
  }
  return out.join("\n");
}

function main(): void {
  if (!existsSync(DEFAULT_DB)) {
    console.log("Owner queue is empty (no database yet: start the server with npm run server).");
    return;
  }
  const store = new Store();
  try {
    console.log(formatQueue(store.openQueue()));
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
