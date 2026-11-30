import { test } from "node:test";
import assert from "node:assert/strict";
import { describeTiming, parseToday, takeTodayFlag, timing } from "./timing.js";

const today = parseToday("2026-11-28");

test("lead and business last-message days, and whether the business is unanswered", () => {
  const chat = [
    "01/11/2026, 09:00 - FICTIONAL SAMPLE (not a speaker line)",
    "18/11/2026, 09:14 - Client 1: how much?",
    "18/11/2026, 09:20 - Business: ₦450,000",
    "25/11/2026, 10:00 - Client 2: ok",
    "25/11/2026, 11:00 - Business: When is the date?",
  ].join("\n");
  assert.deepEqual(timing(chat, today), { today, leadDaysAgo: 3, businessDaysAgo: 3, businessUnanswered: true });
});

test("lead wrote last: business is answered", () => {
  const t = timing("28/11/2026, 09:00 - Business: hi\n28/11/2026, 09:05 - Client 1: abeg how much", today);
  assert.equal(t.businessUnanswered, false);
  assert.equal(describeTiming(t), "Today's date: 2026-11-28\nLead's last message was today.\nBusiness's last message was today, unanswered: no.");
});

test("lead only, 2-digit years and am/pm", () => {
  const t = timing("18/11/26, 7:42 am - Client 1: how much for wedding?", today);
  assert.equal(describeTiming(t), "Today's date: 2026-11-28\nLead's last message was 10 days ago.\nThe business hasn't replied yet.");
});

test("day counts cross months and years correctly", () => {
  assert.equal(timing("31/12/2025, 10:00 - Client 1: hi", parseToday("2026-01-01")).leadDaysAgo, 1);
  assert.equal(timing("28/02/2026, 10:00 - Client 1: hi", parseToday("2026-03-01")).leadDaysAgo, 1);
});

test("--today flag: parsed, removed from args, validated", () => {
  assert.deepEqual(takeTodayFlag(["a.txt", "--today=2026-11-28", "b.md"], 0), { args: ["a.txt", "b.md"], today });
  assert.deepEqual(takeTodayFlag(["a.txt"], 42), { args: ["a.txt"], today: 42 });
  assert.throws(() => takeTodayFlag(["--today=2026-02-30"]), /real date/);
  assert.throws(() => takeTodayFlag(["--today=28/11/2026"]), /real date/);
});
