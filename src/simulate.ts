// npm run simulate -- "<message>" [--from=<number>] [--owner] [--button=send|change|ignore|reply|done[:<item>]] [--name=<name>] [--type=image]
// --owner sends as OWNER_WA_NUMBER. --button taps a reply button (with no item, it's the item the owner is on now);
// "Send anyway" is --button=force. --from= accepts +234..., 234... or 0... .
// Posts a correctly signed, Meta-format webhook to the LOCAL server (127.0.0.1:PORT). Never contacts Meta.
// Then: wait BURST_WAIT_SECONDS and run `npm run queue` (or watch the server's log lines).
import { config } from "dotenv";
import { envValue } from "./llm.js";
import { normalizeNumber } from "./owner.js";
import { metaPayload, signBody } from "./transport.js";

config({ quiet: true });

/** A fictional number (555), so a simulated customer is never a real one. */
const DEFAULT_FROM = "15550001234";
const DEFAULT_NAME = "Test Customer";

const USAGE = 'Usage: npm run simulate -- "<message>" [--from=<number>] [--owner] [--button=send|change|ignore|reply|force|done] [--name=<name>] [--type=image]';

const TITLES: Record<string, string> = { send: "Send", change: "Change it", ignore: "Ignore", reply: "Reply", force: "Send anyway", done: "Done" };

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const asOwner = args.includes("--owner");
  const text = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const type = flag("type") ?? "text";
  const tapped = flag("button");
  const button = tapped ? { id: tapped, title: TITLES[tapped.split(":")[0]] ?? tapped } : undefined;
  if (tapped && !TITLES[tapped.split(":")[0]]) {
    console.error(`--button must be one of: ${Object.keys(TITLES).join(", ")} (optionally :<item>)`);
    process.exitCode = 1;
    return;
  }
  if (type === "text" && !text && !button) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const secret = envValue(process.env, "WA_APP_SECRET");
  if (!secret) {
    console.error("Set WA_APP_SECRET in .env (the same value the server uses).");
    process.exitCode = 1;
    return;
  }
  const port = envValue(process.env, "PORT") ?? "3000";
  const owner = envValue(process.env, "OWNER_WA_NUMBER");
  if (asOwner && !owner) {
    console.error("--owner needs OWNER_WA_NUMBER in .env (the same value the server uses).");
    process.exitCode = 1;
    return;
  }
  // Meta sends numbers as digits-only E.164, so the simulator does too.
  const from = normalizeNumber((asOwner ? owner : flag("from")) ?? DEFAULT_FROM);
  const name = flag("name") ?? (asOwner ? "Owner" : DEFAULT_NAME);
  const body = JSON.stringify(metaPayload([{ from, name, text, type, button }]));

  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signBody(body, secret) },
      body,
    });
  } catch {
    console.error(`Couldn't reach the server on port ${port}. Start it with: npm run server`);
    process.exitCode = 1;
    return;
  }
  console.log(`Server answered ${res.status} ${await res.text()}`);
  if (!res.ok) process.exitCode = 1;
  else if (asOwner) console.log("Owner messages are handled at once. The reply is in: npm run queue (Recent owner chat)");
  else console.log("It processes the message after BURST_WAIT_SECONDS. Then run: npm run queue");
}

await main();
