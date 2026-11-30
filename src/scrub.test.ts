import { test } from "node:test";
import assert from "node:assert/strict";
import { scrub, unscrub } from "./scrub.js";

const line = (name: string, msg: string) => `12/03/2026, 14:05 - ${name}: ${msg}`;

// --- Phone numbers ---

test("Nigerian local numbers: plain, spaced, dashed", () => {
  for (const n of ["08031234567", "0803 123 4567", "0803-123-4567", "080 1234 5678", "0901 234 5678", "07012345678"]) {
    const { text, mapping } = scrub(`call me on ${n} please`);
    assert.equal(text, "call me on [PHONE 1] please", n);
    assert.equal(mapping.get("[PHONE 1]"), n);
  }
});

test("Nigerian +234 / 234 / (0) numbers", () => {
  for (const n of ["+2348031234567", "+234 803 123 4567", "+234-803-123-4567", "2348031234567", "+234 (0)803 123 4567", "002348031234567"]) {
    const { text } = scrub(`my line: ${n}.`);
    assert.equal(text, "my line: [PHONE 1].", n);
  }
});

test("international numbers with +", () => {
  for (const n of ["+44 20 7946 0958", "+1 (415) 555-0134", "+233 24 123 4567", "+27821234567"]) {
    const { text } = scrub(`reach me at ${n} today`);
    assert.equal(text, "reach me at [PHONE 1] today", n);
  }
});

test("same number in different formats gets the same placeholder", () => {
  const { text } = scrub("0803 123 4567 or 08031234567, office +44 20 7946 0958");
  assert.equal(text, "[PHONE 1] or [PHONE 1], office [PHONE 2]");
});

test("leaves dates, times and prices alone", () => {
  const input = line("Business", "It's ₦250,000 for 4 hours on 20/12/2026 at 10:30. Order 12345678.");
  assert.equal(scrub(input, { businessNames: ["Business"] }).text, input);
});

// --- Emails ---

test("email addresses", () => {
  const { text, mapping } = scrub("Send it to ada.obi+events@example.com or ADA.OBI+events@example.com, cc tunde_1@mail.example.ng");
  assert.equal(text, "Send it to [EMAIL 1] or [EMAIL 1], cc [EMAIL 2]");
  assert.equal(mapping.get("[EMAIL 2]"), "tunde_1@mail.example.ng");
});

// --- Speaker names ---

test("WhatsApp speakers become Business and Client 1, 2 in order", () => {
  const input = [
    line("Ada Obi", "Hi, how much for a wedding?"),
    line("Example Studio", "Hello! Our full-day package is ₦450,000."),
    line("Tunde 🎉", "Can we do half day?"),
    line("Ada Obi", "Yes please"),
  ].join("\n");
  const { text, mapping, businessFound } = scrub(input, { businessNames: ["example studio"] });
  assert.equal(
    text,
    [
      line("Client 1", "Hi, how much for a wedding?"),
      line("Business", "Hello! Our full-day package is ₦450,000."),
      line("Client 2", "Can we do half day?"),
      line("Client 1", "Yes please"),
    ].join("\n"),
  );
  assert.equal(businessFound, true);
  assert.equal(mapping.get("Client 1"), "Ada Obi");
  assert.equal(mapping.get("Client 2"), "Tunde 🎉");
});

test("am/pm and seconds timestamps", () => {
  const { text } = scrub("1/3/26, 2:05 pm - Ada Obi: hi\n01/03/2026, 14:05:09 - Ada Obi: hello");
  assert.equal(text, "1/3/26, 2:05 pm - Client 1: hi\n01/03/2026, 14:05:09 - Client 1: hello");
});

test("names inside message text are replaced too", () => {
  const input = [line("Ada Obi", "hi"), line("Example Studio", "Thanks Ada! Ada Obi, right? Regards, Example Studio")].join("\n");
  const { text } = scrub(input, { businessNames: ["Example Studio"] });
  assert.equal(text, [line("Client 1", "hi"), line("Business", "Thanks Client 1! Client 1, right? Regards, Business")].join("\n"));
});

test("system lines and multi-line message continuations are kept", () => {
  const input = "12/03/2026, 14:00 - Messages are end-to-end encrypted.\n" + line("Ada Obi", "first line") + "\nsecond line";
  const { text } = scrub(input);
  assert.equal(text, "12/03/2026, 14:00 - Messages are end-to-end encrypted.\n" + line("Client 1", "first line") + "\nsecond line");
});

test("businessFound is false when no speaker matches the profile name", () => {
  assert.equal(scrub(line("Ada Obi", "hi"), { businessNames: ["Example Studio"] }).businessFound, false);
});

// --- unscrub ---

test("unscrub restores names, phones and emails, Client 10 before Client 1", () => {
  const mapping = new Map([
    ["Client 1", "Ada"],
    ["Client 10", "Bola"],
    ["[PHONE 1]", "0803 123 4567"],
  ]);
  assert.equal(unscrub("Hi Client 1 and Client 10, call [PHONE 1]", mapping), "Hi Ada and Bola, call 0803 123 4567");
});

test("unscrub with firstNames gives clients their first name only", () => {
  const mapping = new Map([
    ["Client 1", "Zed Sampleson"],
    ["Client 2", "Yemi Sampleson"],
    ["Business", "Example Studio"],
  ]);
  assert.equal(unscrub("Hi Client 1 and Client 2! Business", mapping, { firstNames: true }), "Hi Zed and Yemi! Example Studio");
});
