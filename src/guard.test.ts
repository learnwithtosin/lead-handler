import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDraft, pidginIn, registerCheck, unbackedPolicies, wordCount } from "./guard.js";

const profile = `- **Price range:** ₦60,000 to ₦450,000
- **Payment terms:** Deposit: 50% to book; balance on the day.
1. Mini Portrait: ₦60,000
2. Half-Day Event: ₦180,000`;
const conversation = `02/11/2026, 09:14 - Client 1: Is 14/12/2026 free? It's on 20 December too
02/11/2026, 09:20 - Business: Hi Client 1!`;
const check = (draft: string) => checkDraft(draft, { profile, conversation });

// --- Amounts ---

test("known amounts pass in any common format", () => {
  assert.deepEqual(check("Mini Portrait is ₦60,000, or N180,000 for half day. ₦60k is the smallest."), []);
});

test("unknown amounts are flagged once each", () => {
  const flags = check("It's ₦50,000 now, ₦50,000 total, NGN 99000 for extras");
  assert.equal(flags.length, 2);
  assert.match(flags[0], /amount "₦50,000"/);
  assert.match(flags[1], /amount "NGN 99000"/);
});

// --- Percentages ---

test("the real deposit percentage passes, others are flagged", () => {
  assert.deepEqual(check("You can pay 50% to book."), []);
  assert.match(check("Pay 30% now, get 10 percent off")[0], /percentage "30%"/);
  assert.equal(check("Pay 30% now, get 10 percent off").length, 2);
});

// --- Dates ---

test("dates from the conversation pass, in any format", () => {
  assert.deepEqual(check("Let me check 14/12 for you. Or December 20th?"), []);
});

test("invented dates are flagged; WhatsApp timestamps don't count as sources", () => {
  assert.match(check("How about 15/12?")[0], /date "15\/12"/);
  assert.match(check("We could do 2 November")[0], /date "2 November"/); // only in a timestamp
  assert.match(check("Or Jan 5th")[0], /date "Jan 5th"/);
});

test("durations and decimals aren't dates", () => {
  assert.deepEqual(check("It takes 1.5 hours, bring 2-3 outfits."), []);
});

// --- Completed-action claims ---

test("claims that something is done or free are flagged", () => {
  for (const phrase of ["I've sent", "I have sent", "already sent", "is free", "is available on"]) {
    const flags = check(`Hi Client 1, ${phrase} it.`);
    assert.equal(flags.length, 1, phrase);
    assert.match(flags[0], /don't claim/);
  }
  assert.equal(check("I’ve sent the details").length, 1); // curly apostrophe
});

test("the safe wording passes", () => {
  assert.deepEqual(check("Let me check the date for you. I'll send the details now."), []);
});

// --- Style ---

test("banned phrases are flagged, case-insensitively", () => {
  const flags = check("No worries! Great question. no pressure at all, feel free to reach out");
  assert.equal(flags.length, 4);
  assert.ok(flags.every((f) => f.includes("sounds like AI")));
});

test("over 60 words is flagged; Client 1 counts as one word", () => {
  assert.equal(wordCount("Hi Client 1, see you"), 4);
  assert.deepEqual(check(Array(60).fill("word").join(" ")), []);
  assert.match(check(Array(61).fill("word").join(" "))[0], /61 words/);
});

test("em dashes are flagged", () => {
  assert.match(check("Sure — let me check")[0], /em dash/);
});

test("more than one emoji is flagged", () => {
  assert.deepEqual(check("Sure 🙂"), []);
  assert.match(check("Sure 🙂🎉")[0], /at most 1 emoji/);
});

test('"is available" is only flagged when it is about a date or time', () => {
  for (const draft of ["That date is available.", "Saturday is available!", "That day is still available", "14/12 is available", "It is available on the 14th"]) {
    assert.equal(check(draft).length, 1, draft);
  }
  for (const draft of ["Outdoor shoots are available.", "The Half-Day package is available for birthdays."]) {
    assert.deepEqual(check(draft), [], draft);
  }
});

test("removal claims are flagged once each", () => {
  for (const phrase of ["removed", "I've removed", "I have removed", "taken you off", "unsubscribed you"]) {
    const flags = check(`Sure, ${phrase} the list.`);
    assert.equal(flags.length, 1, phrase);
    assert.match(flags[0], /don't claim/);
  }
  assert.deepEqual(check("Thanks Client 1. I won't message you again."), []);
});

const policyProfile = `- **Group size:** Mini Portrait: up to 4 people; extra person ₦10,000.
1. **Mini Portrait:** 1 hour, 1 location, 15 edited photos. ₦60,000
2. **Half-Day Event:** 4 hours, 150 edited photos, online gallery. ₦180,000`;
const policies = (draft: string) => unbackedPolicies(draft, policyProfile);

test("policies backed by the profile pass", () => {
  assert.deepEqual(policies("Mini Portrait is up to 4 people. Each extra person is ₦10,000."), []);
  assert.deepEqual(policies("Two extra people? Half-Day includes 150 edited photos and an online gallery."), []);
  assert.deepEqual(policies("15 edited photos are included. Morning light is best, wear plain colours."), []);
  assert.deepEqual(policies("It's only ₦60,000 for 1 hour."), []); // price "only" isn't a policy
  assert.deepEqual(policies("Extra persons are ₦10,000 each, extra guests too."), []); // profile says "extra person"
});

test("policies not in the profile are flagged", () => {
  assert.deepEqual(policies("Up to 10 people is fine."), ["Up to 10 people"]);
  assert.deepEqual(policies("There's no limit on people."), ["no limit"]);
  assert.deepEqual(policies("Maximum of 6 people."), ["Maximum of 6 people"]);
  assert.deepEqual(policies("We allow pets. We only shoot indoors."), ["We allow", "We only"]);
  assert.deepEqual(policies("Deposits are refundable."), ["refundable"]);
  assert.deepEqual(policies("Mini Portrait includes makeup and 15 edited photos."), ["includes makeup"]);
  assert.deepEqual(policies("Light retouching is included."), ["Light retouching is included"]);
  assert.deepEqual(policies("Extra hours are ₦20,000."), ["Extra hours"]);
  assert.deepEqual(unbackedPolicies("Extra guests welcome.", "Mini Portrait: 1 hour"), ["Extra guests"]);
});

test("an unbacked policy becomes a guard flag", () => {
  const flags = checkDraft("Hi Client 1, there's no limit on people.", { profile: policyProfile, conversation: "" });
  assert.equal(flags.length, 1);
  assert.match(flags[0], /check "no limit": business policies/);
});

test("pidginIn finds whole Pidgin words only", () => {
  assert.deepEqual(pidginIn("Abeg, no wahala! I wan book"), ["abeg", "wan", "no wahala"]);
  assert.deepEqual(pidginIn("Wanted nachos, nothing else. Sharpen it"), []);
});

test("register check is two-way", () => {
  const pidginLead = "Client 1: abeg how much for birthday shoot";
  const englishLead = "Client 1: Hi, how much for a wedding?";
  assert.equal(registerCheck(pidginLead, "Hi Tolu! E dey, na ₦60,000. Abeg send your date.").label, "pidgin: ok");
  assert.equal(registerCheck(pidginLead, "Hi Tolu! It's ₦60,000. Which date?").label, "pidgin: MISSING");
  assert.equal(registerCheck(englishLead, "Hi Emeka! It's ₦450,000. Which date?").label, "english: ok");
  const leak = registerCheck(englishLead, "Hi Emeka! Which date you dey plan? Make I check am.");
  assert.equal(leak.label, "english: PIDGIN LEAK");
  assert.equal(leak.ok, false);
  assert.deepEqual(leak.words, ["dey"]);
});
