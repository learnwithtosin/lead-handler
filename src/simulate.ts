// npm run simulate -- "<message>" [--from=<fake number>] [--name=<name>] [--type=image]
// Posts a correctly signed, Meta-format webhook to the LOCAL server (127.0.0.1:PORT). Never contacts Meta.
// Then: wait BURST_WAIT_SECONDS and run `npm run queue` (or watch the server's log lines).
import { config } from "dotenv";
import { envValue } from "./llm.js";
import { metaPayload, signBody } from "./transport.js";

config({ quiet: true });

/** A fictional number (555), so a simulated customer is never a real one. */
const DEFAULT_FROM = "15550001234";
const DEFAULT_NAME = "Test Customer";

const USAGE = 'Usage: npm run simulate -- "<message>" [--from=<fake number>] [--name=<name>] [--type=image]';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const text = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  const type = flag("type") ?? "text";
  if (type === "text" && !text) {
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
  const from = flag("from") ?? DEFAULT_FROM;
  const body = JSON.stringify(metaPayload([{ from, name: flag("name") ?? DEFAULT_NAME, text, type }]));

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
  else console.log("It processes the message after BURST_WAIT_SECONDS. Then run: npm run queue");
}

await main();
