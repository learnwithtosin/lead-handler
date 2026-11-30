// npm run eval [-- <prompt.md> [<profile.md>]]
// Runs every samples/*.txt through classify, compares the bucket with its "EXPECTED:" line, prints a table and a score.
// Compare prompts with: npm run eval -- prompts/classify-v1.md
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { BUCKETS, classify, classifyError, DEFAULT_PROMPT, load, readyDraft } from "./classify.js";
import { MissingKeyError } from "./llm.js";

const SAMPLES_DIR = "samples";
const DEFAULT_PROFILE = "profiles/example-photographer.md";
/** Wait between model calls (including retries) to stay under the free-tier rate limit. */
const PAUSE_MS = 2_000;

interface Row {
  file: string;
  expected: string;
  got: string;
  ok: boolean;
  flags: string[];
  reason?: string;
  draft?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function printTable(rows: Row[]): void {
  const header = { file: "file", expected: "expected", got: "got" };
  const w = (key: keyof typeof header) => Math.max(header[key].length, ...rows.map((r) => r[key].length));
  const line = (file: string, expected: string, got: string, mark: string, flags: string) =>
    `${file.padEnd(w("file"))}  ${expected.padEnd(w("expected"))}  ${got.padEnd(w("got"))}  ${mark}  ${flags}`;
  console.log(line("file", "expected", "got", "  ", "guard flags"));
  for (const r of rows) console.log(line(r.file, r.expected, r.got, r.ok ? "✅" : "❌", r.flags.length ? String(r.flags.length) : "-"));
}

async function main(): Promise<void> {
  const [promptPath = DEFAULT_PROMPT, profilePath = DEFAULT_PROFILE] = process.argv.slice(2);
  const files = readdirSync(SAMPLES_DIR).filter((f) => f.endsWith(".txt")).sort();
  console.log(`Prompt: ${promptPath}\nProfile: ${profilePath}\nSamples: ${files.length}\n`);

  const rows: Row[] = [];
  for (const [i, file] of files.entries()) {
    if (i > 0) await sleep(PAUSE_MS);
    console.log(`Running ${file}...`);
    const loaded = load(join(SAMPLES_DIR, file), profilePath, promptPath);
    if (!loaded) {
      process.exitCode = 1;
      return;
    }
    const { profile, prepared } = loaded;
    const expected = prepared.expected ?? "?";
    if (!BUCKETS.includes(expected as never)) console.warn(`  ${file} has no valid "EXPECTED: <bucket>" line.`);
    for (const w of prepared.warnings) console.warn(`  Warning: ${w}`);

    try {
      const checked = await classify(prepared, profile, PAUSE_MS);
      const { bucket, reason } = checked.result;
      rows.push({ file, expected, got: bucket, ok: bucket === expected, flags: checked.flags, reason, draft: readyDraft(checked, prepared) });
    } catch (err) {
      if (err instanceof MissingKeyError) {
        console.error(err.message);
        process.exitCode = 1;
        return;
      }
      rows.push({ file, expected, got: "error", ok: false, flags: [], reason: classifyError(err) });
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
    if (r.draft) console.log(`Draft: ${r.draft}`);
    console.log("");
  }
}

await main();
