// npm run eval [-- <prompt.md> [<profile.md>] [--today=YYYY-MM-DD]]
// Runs every samples/*.txt through classify, compares the bucket with its "EXPECTED:" line, prints a table and a score.
// Compare prompts with: npm run eval -- prompts/classify-v4.md
// "Today" is fixed (EVAL_TODAY) so results don't change with the day you run it; samples are dated against it.
// Model-call log lines go to stderr; redirect stdout (> eval-v6.txt) to keep just the report.
// The "question" column shows the AI's question_type, with "auto" if AUTO_REPLY=simple would answer it by itself.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { BUCKETS, classify, DEFAULT_PROMPT, load, restoreNames } from "./classify.js";
import { autoSendBlockers, simpleBlockers } from "./decide.js";
import { registerCheck } from "./guard.js";
import { isoDate, parseToday, takeTodayFlag } from "./timing.js";

const SAMPLES_DIR = "samples";
const DEFAULT_PROFILE = "profiles/example-photographer.md";
/** Wait between samples and before JSON/guard retries, to stay under the free-tier rate limit. */
const PAUSE_MS = 2_000;
const EVAL_TODAY = "2026-11-28";
/** Handoffs that will repeat for every sample: stop instead of burning through the rest. */
const STOP_CODES = ["missing_key", "config", "daily_limit", "auth", "model_not_found"];

interface Row {
  file: string;
  expected: string;
  got: string;
  ok: boolean;
  /** "ready", or "handoff:<code>". */
  status: string;
  flags: string[];
  /** Two-way language check: "pidgin: ok/MISSING", "english: ok/PIDGIN LEAK", or "-" with no draft. */
  register: string;
  registerWords: string[];
  /** The AI's question_type, plus " auto" if AUTO_REPLY=simple would send it by itself (the 24h window aside). */
  question: string;
  reason?: string;
  draft?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function printTable(rows: Row[]): void {
  const cols = ["file", "expected", "got", "status"] as const;
  const w = (key: (typeof cols)[number]) => Math.max(key.length, ...rows.map((r) => r[key].length));
  const count = (list: string[]) => (list.length ? String(list.length) : "-");
  const qw = Math.max("question".length, ...rows.map((r) => r.question.length));
  const line = (r: Pick<Row, (typeof cols)[number]>, mark: string, flags: string, register: string, question: string) =>
    `${r.file.padEnd(w("file"))}  ${r.expected.padEnd(w("expected"))}  ${r.got.padEnd(w("got"))}  ${mark}  ${r.status.padEnd(w("status"))}  ${flags.padEnd(11)}  ${question.padEnd(qw)}  ${register}`;
  console.log(line({ file: "file", expected: "expected", got: "got", status: "status" }, "  ", "guard flags", "register", "question"));
  for (const r of rows) console.log(line(r, r.ok ? "✅" : "❌", count(r.flags), r.register, r.question));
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

    const outcome = await classify(prepared, profile, { pauseMs: PAUSE_MS });
    const status = outcome.status === "ready" ? "ready" : `handoff:${outcome.code}`;
    const result = outcome.result;
    const draft = result ? restoreNames(result, prepared) : undefined;
    const register = draft ? registerCheck(leadText, draft) : { label: "-", words: [] };
    // What the lead wrote since the business last did: the burst an auto-reply would answer.
    const lines = prepared.scrubbed.text.split("\n");
    const lastBusiness = lines.map((l) => / - Business: /.test(l)).lastIndexOf(true);
    const burst = lines.slice(lastBusiness + 1).filter((l) => / - Client \d+: /.test(l)).join("\n");
    const auto = outcome.status === "ready" && !autoSendBlockers(burst, outcome.result).length && !simpleBlockers(outcome.result, profile).length;
    const question = result ? `${result.question_type}${auto ? " auto" : ""}` : "-";
    rows.push({
      file,
      expected,
      got: result?.bucket ?? "-",
      ok: result?.bucket === expected,
      status,
      flags: outcome.status === "handoff" ? outcome.flags : [],
      register: register.label,
      registerWords: register.words,
      question,
      reason: outcome.status === "handoff" ? `${outcome.reason}${result ? ` AI's reason: ${result.reason}` : ""}` : result?.reason,
      draft,
    });
    if (outcome.status === "handoff" && STOP_CODES.includes(outcome.code)) {
      console.error(`Stopping eval: ${outcome.reason}`);
      break;
    }
  }

  console.log("");
  printTable(rows);
  const score = rows.filter((r) => r.ok).length;
  const ready = rows.filter((r) => r.status === "ready").length;
  const auto = rows.filter((r) => r.question.endsWith(" auto")).length;
  console.log(`\nScore: ${score}/${files.length} buckets right; ${ready}/${files.length} drafts ready (passed all checks); ${auto} would be auto-replied\n`);

  for (const r of rows) {
    console.log(`--- ${r.file} (${r.ok ? "✅" : "❌"} expected ${r.expected}, got ${r.got}, ${r.status})`);
    if (r.reason) console.log(`Reason: ${r.reason}`);
    if (r.flags.length) {
      console.log("CHECK THESE:");
      for (const f of r.flags) console.log(`  - ${f}`);
    }
    if (r.register === "pidgin: MISSING") console.log("Register: the lead wrote in Pidgin but the draft has no Pidgin words.");
    if (r.register === "english: PIDGIN LEAK") console.log(`Register: English lead, but the draft has Pidgin (${r.registerWords.join(", ")}).`);
    if (r.draft) console.log(`${r.status === "ready" ? "Draft" : "Draft (did NOT pass checks)"}: ${r.draft}`);
    console.log("");
  }
}

await main();
