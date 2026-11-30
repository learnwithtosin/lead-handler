// npm run eval [-- <prompt.md> [<profile.md>] [--today=YYYY-MM-DD]]
// Runs every samples/*.txt through classify, compares the bucket with its "EXPECTED:" line, prints a table and a score.
// Compare prompts with: npm run eval -- prompts/classify-v2.md
// "Today" is fixed (EVAL_TODAY) so results don't change with the day you run it; samples are dated against it.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { BUCKETS, classify, classifyError, DEFAULT_PROMPT, load, readyDraft } from "./classify.js";
import { pidginIn, ruleSentences } from "./guard.js";
import { MissingKeyError } from "./llm.js";
import { isoDate, parseToday, takeTodayFlag } from "./timing.js";

const SAMPLES_DIR = "samples";
const DEFAULT_PROFILE = "profiles/example-photographer.md";
/** Wait between model calls (including retries) to stay under the free-tier rate limit. */
const PAUSE_MS = 2_000;
const EVAL_TODAY = "2026-11-28";

interface Row {
  file: string;
  expected: string;
  got: string;
  ok: boolean;
  flags: string[];
  /** Sentences stating a rule or limit, for review by eye (not a fail). */
  facts: string[];
  /** For leads who wrote in Pidgin: did the draft reply in Pidgin? "-" for other leads. */
  register: string;
  reason?: string;
  draft?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function printTable(rows: Row[]): void {
  const header = { file: "file", expected: "expected", got: "got" };
  const w = (key: keyof typeof header) => Math.max(header[key].length, ...rows.map((r) => r[key].length));
  const count = (list: string[]) => (list.length ? String(list.length) : "-");
  const line = (file: string, expected: string, got: string, mark: string, flags: string, facts: string, register: string) =>
    `${file.padEnd(w("file"))}  ${expected.padEnd(w("expected"))}  ${got.padEnd(w("got"))}  ${mark}  ${flags.padEnd(11)}  ${facts.padEnd(11)}  ${register}`;
  console.log(line("file", "expected", "got", "  ", "guard flags", "facts", "register"));
  for (const r of rows) {
    console.log(line(r.file, r.expected, r.got, r.ok ? "✅" : "❌", count(r.flags), count(r.facts), r.register));
  }
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof takeTodayFlag>;
  try {
    parsed = takeTodayFlag(process.argv.slice(2), parseToday(EVAL_TODAY));
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
    return;
  }
  const [promptPath = DEFAULT_PROMPT, profilePath = DEFAULT_PROFILE] = parsed.args;
  const files = readdirSync(SAMPLES_DIR).filter((f) => f.endsWith(".txt")).sort();
  console.log(`Prompt: ${promptPath}\nProfile: ${profilePath}\nToday: ${isoDate(parsed.today)}\nSamples: ${files.length}\n`);

  const rows: Row[] = [];
  for (const [i, file] of files.entries()) {
    if (i > 0) await sleep(PAUSE_MS);
    console.log(`Running ${file}...`);
    const loaded = load(join(SAMPLES_DIR, file), profilePath, promptPath, parsed.today);
    if (!loaded) {
      process.exitCode = 1;
      return;
    }
    const { profile, prepared } = loaded;
    const expected = prepared.expected ?? "?";
    if (!BUCKETS.includes(expected as never)) console.warn(`  ${file} has no valid "EXPECTED: <bucket>" line.`);
    for (const w of prepared.warnings) console.warn(`  Warning: ${w}`);
    const leadText = prepared.scrubbed.text.split("\n").filter((l) => / - Client \d+: /.test(l)).join("\n");
    const leadPidgin = pidginIn(leadText).length > 0;

    try {
      const checked = await classify(prepared, profile, PAUSE_MS);
      const { bucket, reason } = checked.result;
      const draft = readyDraft(checked, prepared);
      const register = !leadPidgin ? "-" : pidginIn(draft).length ? "pidgin: ok" : "pidgin: MISSING";
      rows.push({ file, expected, got: bucket, ok: bucket === expected, flags: checked.flags, facts: ruleSentences(draft), register, reason, draft });
    } catch (err) {
      if (err instanceof MissingKeyError) {
        console.error(err.message);
        process.exitCode = 1;
        return;
      }
      rows.push({ file, expected, got: "error", ok: false, flags: [], facts: [], register: "-", reason: classifyError(err) });
    }
  }

  console.log("");
  printTable(rows);
  const score = rows.filter((r) => r.ok).length;
  console.log(`\nScore: ${score}/${rows.length}\n`);

  for (const r of rows) {
    console.log(`--- ${r.file} (${r.ok ? "✅" : "❌"} expected ${r.expected}, got ${r.got})`);
    if (r.reason) console.log(`Reason: ${r.reason}`);
    if (r.flags.length) {
      console.log("CHECK THESE:");
      for (const f of r.flags) console.log(`  - ${f}`);
    }
    if (r.facts.length) {
      console.log("Facts not in the profile? (review by eye):");
      for (const f of r.facts) console.log(`  - ${f}`);
    }
    if (r.register === "pidgin: MISSING") console.log("Register: the lead wrote in Pidgin but the draft has no Pidgin words.");
    if (r.draft) console.log(`Draft: ${r.draft}`);
    console.log("");
  }
}

await main();
