import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { parseToday } from "./timing.js";
import { buildPrompt, InvalidOutputError, parseClassification, prepare, profileField, splitExpected } from "./classify.js";
import { describeFailure, MissingKeyError } from "./llm.js";

const valid = {
  bucket: "lukewarm",
  reason: 'Said "we\'ll think about it" right after the price.',
  objection: "price",
  next_step: "Check in on Friday with the Half-Day option.",
  draft_reply: "Hi Client 1!",
};

/** Older prompts (v1-v5) don't send the auto-reply fields: they default to "not simple". */
const defaults = { question_type: "other", simple: false, confidence: "low" };

test("accepts valid JSON, with or without a ```json fence", () => {
  assert.deepEqual(parseClassification(JSON.stringify(valid)), { ...valid, ...defaults });
  assert.deepEqual(parseClassification("```json\n" + JSON.stringify(valid) + "\n```"), { ...valid, ...defaults });
});

test("auto-reply fields: read when valid; missing or odd values fall back to not simple, never a retry", () => {
  const full = { ...valid, question_type: "price", simple: true, confidence: "high", topic: "  the Mini\nPortrait price " };
  assert.deepEqual(parseClassification(JSON.stringify(full)), { ...full, topic: "the Mini Portrait price" });
  const odd = { ...valid, question_type: "pricing", simple: "yes", confidence: "very high", topic: "" };
  assert.deepEqual(parseClassification(JSON.stringify(odd)), { ...valid, ...defaults });
});

test("rejects bad JSON, wrong bucket, wrong objection, empty draft", () => {
  for (const raw of [
    "not json",
    "[]",
    JSON.stringify({ ...valid, bucket: "very_hot" }),
    JSON.stringify({ ...valid, objection: "budget" }),
    JSON.stringify({ ...valid, draft_reply: "  " }),
    JSON.stringify({ ...valid, next_step: undefined }),
    JSON.stringify({ ...valid, reason: 42 }),
  ]) {
    assert.throws(() => parseClassification(raw), InvalidOutputError, raw);
  }
});

const profile = `# Profile
- **Business name:** Example Studio
- **Offer:** Photography
- **Price range:** ₦60,000 to ₦450,000
Tone: Warm, short`;

test("buildPrompt fills profile fields, profile, conversation; drops comments; leaves JSON braces", () => {
  const template = '<!-- note -->\n{business_name} sells {offer} at {price_range}. Tone: {tone}.\n{ "bucket": "hot" }\n{conversation}';
  assert.equal(
    buildPrompt(template, profile, " chat $& "),
    'Example Studio sells Photography at ₦60,000 to ₦450,000. Tone: Warm, short.\n{ "bucket": "hot" }\nchat $&',
  );
  assert.ok(buildPrompt("{profile}", profile, "").includes("**Offer:** Photography"));
});

test("buildPrompt says which profile field is missing", () => {
  assert.throws(() => buildPrompt("{offer}", "- **Business name:** X", ""), /missing "Offer", "Price range", "Tone"/);
});

test("profileField reads bold and plain forms", () => {
  assert.equal(profileField(profile, "Business name"), "Example Studio");
  assert.equal(profileField(profile, "Tone"), "Warm, short");
  assert.equal(profileField(profile, "Packages"), undefined);
});

test("missing key gives the setup message", () => {
  assert.deepEqual(describeFailure(new MissingKeyError()), { code: "missing_key", reason: "Copy .env.example to .env and add your Gemini key." });
});

test("splitExpected reads the label and removes it", () => {
  assert.deepEqual(splitExpected("EXPECTED: Warm\n01/01/2026, 10:00 - Ada: hi\n"), {
    expected: "warm",
    conversation: "01/01/2026, 10:00 - Ada: hi\n",
  });
  assert.equal(splitExpected("01/01/2026, 10:00 - Ada: hi").expected, undefined);
});

test("every sample has a valid EXPECTED line that never reaches the prompt", () => {
  const profile = readFileSync("profiles/example-photographer.md", "utf8");
  for (const version of ["v1", "v2", "v3", "v4", "v5"]) {
    const template = readFileSync(`prompts/classify-${version}.md`, "utf8");
    for (const file of readdirSync("samples").filter((f) => f.endsWith(".txt"))) {
      const prepared = prepare(readFileSync(`samples/${file}`, "utf8"), profile, template);
      assert.ok(["hot", "warm", "lukewarm", "cold", "not_interested"].includes(prepared.expected ?? ""), file);
      assert.ok(!/EXPECTED/i.test(prepared.prompt), `${file} leaked EXPECTED into the ${version} prompt`);
      assert.deepEqual(prepared.warnings, [], file);
      assert.ok(!/\{(business_name|offer|price_range|tone|profile|conversation|timing)\}/.test(prepared.prompt), file);
    }
  }
});

test("v5 prompt gets the timing block, dated against eval's fixed today", () => {
  const profile = readFileSync("profiles/example-photographer.md", "utf8");
  const template = readFileSync("prompts/classify-v5.md", "utf8");
  const today = parseToday("2026-11-28");
  const cold = prepare(readFileSync("samples/cold-wedding-10-days.txt", "utf8"), profile, template, today).prompt;
  assert.match(cold, /Today's date: 2026-11-28\nLead's last message was 10 days ago\.\nThe business hasn't replied yet\./);
  const pidgin = prepare(readFileSync("samples/hot-pidgin.txt", "utf8"), profile, template, today).prompt;
  assert.match(pidgin, /Lead's last message was 1 day ago\./);
});
