import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkDraft, findIssues, paymentDetails, pidginIn, registerCheck, toneIssues, unbackedPolicies, wordCount } from "./guard.js";
import { replyContext } from "./timing.js";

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

// --- Amounts worked out from profile facts (live bug: "deposit is 50% (₦30,000)" was flagged) ---

const example = readFileSync("profiles/example-photographer.md", "utf8");
const exampleChat = "02/12/2026, 09:14 - Client 1: How much is the mini portrait? We are 6 people.";
const amountIssues = (draft: string, chat = exampleChat) =>
  findIssues(draft, { profile: example, conversation: chat }).filter((i) => i.kind === "amount").map((i) => i.text);

test("derived: deposit % × a package price passes (the live bug)", () => {
  assert.deepEqual(amountIssues("The Mini Portrait is ₦60,000 and the deposit is 50% (₦30,000)."), []);
  assert.deepEqual(amountIssues("For the Half-Day Event, the 50% deposit is ₦90,000."), []);
  assert.deepEqual(amountIssues("The Full-Day Wedding deposit is ₦225,000."), []);
});

test("derived: balance (price − deposit) passes", () => {
  assert.deepEqual(amountIssues("Pay ₦30,000 now to book and the balance of ₦30,000 on the day."), []);
  assert.deepEqual(amountIssues("Deposit ₦90,000, then ₦90,000 balance on the day."), []);
});

test("derived: package price × a quantity written in the draft or chat passes", () => {
  assert.deepEqual(amountIssues("Two Mini Portrait sessions would be ₦120,000."), []);
  assert.deepEqual(amountIssues("3 packages come to ₦540,000.", "Client 1: I need 3 packages of the half-day"), []);
  assert.deepEqual(amountIssues("₦60,000 x 2 = ₦120,000."), []);
});

test("derived: extra-person fee × count, and the total, pass", () => {
  assert.deepEqual(amountIssues("Up to 4 people are included; 2 extra people at ₦10,000 each is ₦20,000, so ₦80,000 in total."), []);
  assert.deepEqual(amountIssues("For one extra person it's ₦70,000 in total."), []);
});

test("amounts that can't be worked out are still flagged", () => {
  // No count anywhere: ₦70,000 isn't ₦60,000 + 1 × ₦10,000 unless a count is written.
  assert.deepEqual(amountIssues("The Mini Portrait is ₦70,000.", "Client 1: How much?"), ["₦70,000"]);
  assert.deepEqual(amountIssues("The deposit is ₦25,000.", "Client 1: How much?"), ["₦25,000"]);
  assert.deepEqual(amountIssues("Two Mini Portraits are ₦130,000.", "Client 1: How much?"), ["₦130,000"]);
  // "box 2" isn't a count.
  assert.deepEqual(amountIssues("Tick box 2 for ₦120,000.", "Client 1: How much?"), ["₦120,000"]);
});

// --- Payment details ---

test("paymentDetails: the profile's section if filled in; none if missing or empty", () => {
  assert.match(paymentDetails(example)!, /Example Bank[\s\S]*0000000000/);
  assert.equal(paymentDetails(profile), undefined);
  assert.equal(paymentDetails("## Payment details\n\nNothing yet.\n\n## Other"), undefined);
  assert.equal(paymentDetails("## Payment details\n- **Payment link:** example.com/pay"), "- **Payment link:** example.com/pay");
});

test("no payment details in the profile: a promise to send them is flagged (the live bug)", () => {
  for (const draft of [
    "The deposit is 50%. I'll send the payment details now.",
    "I will share the account details shortly.",
    "Great! I'm sending you the bank details.",
    "Let me send you our account number.",
    "Payment details are coming!",
  ]) {
    const issue = findIssues(draft, { profile, conversation }).find((i) => i.kind === "claim");
    assert.ok(issue, draft);
    assert.match(issue.message, /no payment details in the profile/);
  }
  // With details in the profile, that's not a guard problem (the auto-reply rules still hold it for the owner).
  assert.ok(!findIssues("I'll send the payment details now.", { profile: example, conversation }).some((i) => i.kind === "claim"));
});

test("account numbers in a reply must be the profile's", () => {
  const facts = (draft: string) => findIssues(draft, { profile: example, conversation: "" }).filter((i) => i.kind === "account").map((i) => i.text);
  assert.deepEqual(facts("Pay to Example Bank, Example Studio, 0000000000."), []);
  assert.deepEqual(facts("Pay to Example Bank, 0123456789."), ["0123456789"]);
  assert.deepEqual(facts("It's ₦60,000 for 15 edited photos."), [], "amounts and small numbers aren't account numbers");
});

// --- Answer only the latest question, and tone (AI drafts only) ---

const followUpChat = [
  "02/12/2026, 09:14 - Client 1: I want to book a shoot for my sister",
  "02/12/2026, 09:20 - Business: Lovely! The Mini Portrait is a good fit 😊",
  "02/12/2026, 15:02 - Client 1: How much is the mini portrait?",
].join("\n");

test("replyContext: the lead's latest messages, the business's last one, and whether it's a follow-up (24h)", () => {
  assert.deepEqual(replyContext(followUpChat), {
    latest: "How much is the mini portrait?",
    lastBusiness: "Lovely! The Mini Portrait is a good fit 😊",
    followUp: true,
  });
  const late = followUpChat.replace("02/12/2026, 15:02", "04/12/2026, 15:02");
  assert.equal(replyContext(late).followUp, false, "over 24h later: a fresh reply may greet");
  assert.deepEqual(replyContext("02/12/2026, 9:14 am - Client 1: Hi\nsecond line"), { latest: "Hi\nsecond line", lastBusiness: undefined, followUp: false });
  assert.equal(replyContext("02/12/2026, 11:50 pm - Business: Hi\n03/12/2026, 12:10 am - Client 1: ok").followUp, true, "am/pm across midnight");
});

test("over-answering: deposit terms or account details only when the latest message asks to pay or book", () => {
  const issues = (draft: string, chat = followUpChat) =>
    findIssues(draft, { profile: example, conversation: chat, reply: replyContext(chat) }).filter((i) => i.kind === "extra").map((i) => i.text);
  assert.deepEqual(issues("The Mini Portrait is ₦60,000. Deposit is 50% to book."), ["Deposit"]);
  assert.deepEqual(issues("It's ₦60,000. Example Studio, 0000000000."), ["0000000000"]);
  assert.deepEqual(issues("The Mini Portrait is ₦60,000 for 1 hour."), []);
  const asksToBook = followUpChat.replace("How much is the mini portrait?", "How do I book the mini portrait?");
  assert.deepEqual(issues("The deposit is 50% to book. Pay to Example Bank, 0000000000.", asksToBook), []);
  // Without reply context (the owner's own text), nothing is checked.
  assert.equal(findIssues("Deposit is 50%.", { profile: example, conversation: followUpChat }).filter((i) => i.kind === "extra").length, 0);
});

test("tone: no greeting mid-conversation, no emoji right after an emoji, don't open like the last message", () => {
  const ctx = replyContext(followUpChat);
  const kinds = (draft: string, c = ctx) => toneIssues(draft, c).map((i) => `${i.kind}:${i.text}`);
  assert.deepEqual(kinds("Hi Client 1! It's ₦60,000."), ["greeting:Hi"]);
  assert.deepEqual(kinds("Good morning! It's ₦60,000."), ["greeting:Good morning"]);
  assert.deepEqual(kinds("It's ₦60,000 🙂"), ["emoji:🙂"]);
  assert.deepEqual(kinds("Lovely! The Mini Portrait is ₦60,000."), ["repeat:lovely the"]);
  assert.deepEqual(kinds("It's ₦60,000 for one hour."), []);
  const first = replyContext("02/12/2026, 09:14 - Client 1: How much is the mini portrait?");
  assert.deepEqual(kinds("Hi Client 1! It's ₦60,000 🙂", first), [], "a first reply may greet and use one emoji");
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
