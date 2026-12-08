// npm run queue
// Prints the owner queue: leads the owner should reply to, drafts waiting for approval, and replies that need a template.
// Also shows whether each item was sent to the owner on WhatsApp, and the recent owner chat (useful in dry-run,
// where nothing reaches the owner's phone).
// Shows names and numbers, because the owner needs them to reply. This is terminal output for the owner, not a log.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { DEFAULT_DB, Store, type OwnerChatRow, type QueueRow } from "./store.js";

const LABELS: Record<QueueRow["kind"], string> = {
  handoff: "HANDOFF: please reply yourself",
  draft: "DRAFT TO APPROVE",
  needs_template: "NEEDS A TEMPLATE (24-hour window closed)",
};

const NUDGE: Record<string, string> = {
  sent: "sent to you on WhatsApp",
  waiting: "waiting: you'll get it on WhatsApp after the one you're working on",
  needs_owner_template: "NOT sent: your 24h window was closed. It goes out the next time you message the business number",
  failed: "sending it to you failed. Retried the next time you message the business number",
  not_configured: "not sent: OWNER_WA_NUMBER isn't set",
};

const time = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

export function formatQueue(rows: QueueRow[], chat: OwnerChatRow[] = []): string {
  const out = [rows.length ? `Owner queue: ${rows.length} open` : "Owner queue is empty."];
  for (const r of rows) {
    out.push("");
    out.push(`#${r.id}  ${time(r.created_at)}  ${LABELS[r.kind]} (${r.code})`);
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
    if (r.pending_edit) out.push(`  Waiting for "Send anyway" (or force ${r.id}): ${r.pending_edit}`);
    if (r.nudge_status) out.push(`  Nudge: ${NUDGE[r.nudge_status] ?? r.nudge_status}`);
  }
  if (chat.length) {
    out.push("", "Recent owner chat:");
    for (const c of chat) {
      const [first, ...rest] = c.text.split("\n");
      out.push(`  ${time(c.at)} ${c.direction === "in" ? "You:" : "Bot:"} ${first}`);
      for (const line of rest) out.push(`      ${line}`);
    }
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
    console.log(formatQueue(store.openQueue(), store.ownerChat()));
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
