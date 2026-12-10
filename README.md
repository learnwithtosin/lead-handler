# lead-handler

Helps small businesses and startups follow up with leads who went quiet after asking for a price.

You give it a lead's WhatsApp conversation and your business profile. It:

1. Removes personal details (phone numbers, emails, names) before anything leaves your machine.
2. Asks Gemini to sort the lead into a bucket (hot, warm, lukewarm, cold, not interested) and name the main objection (price, timing, trust, none).
3. Prints the result as JSON (bucket, reason, objection, next step) plus a draft reply **for you to read, edit and send yourself**.
4. If the AI fails for any reason (timeout, busy, bad answer, a draft that keeps failing the checks, a limit reached), it hands the lead back to you with a short reason instead. An unchecked draft is never shown as ready.

The command-line tools never send anything. The WhatsApp webhook server (below) sends a reply on its own only in one narrow case, and by default (`SEND_MODE=dry-run`) it only logs that it *would* send.

## Who it's for

- Small businesses and startups whose leads ask "how much?" and then stop replying.

## Not for

- Spam or mass messaging.
- Sending messages without a human approving them first, except a short reply that only repeats facts from your profile (see "WhatsApp webhook server").

## Setup

```bash
npm install
cp .env.example .env   # then fill in GEMINI_API_KEY; the other settings have safe defaults
```

## Use

```bash
npm run classify -- samples/lukewarm.txt profiles/example-photographer.md [--today=YYYY-MM-DD]
npm run eval     # runs every sample, prints expected vs got and a score (one Gemini call each, plus retries)
npm run eval -- prompts/classify-v2.md   # same, with an older prompt for comparison
npm test         # all tests use a fake model: no API calls
npm run typecheck
```

`classify` exits with 0 when the draft is ready, 2 when it hands off to you, and 1 for bad input.
Results go to stdout; one log line per model call goes to stderr (time, model, latency, ok or failure reason; never message text).

Limits (in `.env`, see `.env.example`): each model call times out after `LLM_CALL_TIMEOUT_SECONDS` (30); one message gets at most `LLM_MAX_CALLS_PER_MESSAGE` calls in total, counting retries, the fallback model and the guard retry (4); and at most `LLM_DAILY_CALL_LIMIT` calls a day (200), counted in `data/llm-usage.json`.

The conversation file must be a WhatsApp export (`dd/mm/yyyy, hh:mm - Name: message`).
The speaker whose name matches `Business name` in the profile is labelled `Business`; everyone else becomes `Client 1`, `Client 2`, and so on.

## WhatsApp webhook server

Not connected to Meta yet: test it locally with the simulator. Nothing here contacts Meta while `SEND_MODE=dry-run` (the default).

```bash
# in .env: WA_VERIFY_TOKEN and WA_APP_SECRET (any long random strings for local testing)
npm run server                    # listens on PORT (3000); logs go to stderr
npm run simulate -- "How much is the mini portrait?" --name="Ada Test"   # signed fake message to 127.0.0.1
npm run simulate -- --type=image  # a non-text message
npm run queue                     # what's waiting for you
```

For each customer, the server waits `BURST_WAIT_SECONDS` (8) after their last message and then classifies the whole conversation once. It then either:

- **answers it at once** (dry-run: logs "would send") if it's a simple question (`AUTO_REPLY=simple`, the default): a price, packages, what's included, location, how to book, deposit/payment, delivery time or the portfolio; the AI is confident and marks it simple; every fact in the reply is in the profile and it passed every check; the customer wrote in the last 24 hours; and nothing touches dates/availability, discounts or negotiating, complaints or refunds, custom requests, opting out, or a promise to check something. You get a one-line FYI: `✅ Auto-replied to Ada: Mini Portrait price (₦60,000)` (`OWNER_FYI_DETAIL=full` to see the whole reply, `OWNER_FYI=off` to stop them); or
- **queues it for you** (`npm run queue`): `HANDOFF` (reply yourself: the AI failed, a photo/voice note, or a send failed), `DRAFT TO APPROVE` (a checked draft that needs you, e.g. about availability), or `NEEDS A TEMPLATE` (the customer's last message is over 24 hours old, so WhatsApp only allows a template).

### Approving from WhatsApp

Set `OWNER_WA_NUMBER` in `.env`. Every customer that needs you is sent to you straight away, in plain words with buttons:

```
New message from Ada 👋
"Are you free on Saturday 14th?"
Suggested reply:
"Hi Ada! Let me check Saturday for you…"
[Send] [Change it] [Ignore]
```

- **Send**: the suggested reply goes to Ada. You get "Sent to Ada ✅" (in test mode: "Test mode: this would have gone to Ada ✅").
- **Change it** (or **Reply** when there's no suggestion): you're asked "Type the reply you want to send to Ada." and your next message is the reply. With several customers open, swipe right on a customer's message to reply to that one; otherwise your text goes to the customer whose Change it you tapped last. The confirmation always names who it went to ("Sent to Ada ✅"). Swiping "ok" onto a message is the same as Send. If your reply says something that doesn't match your profile (a price, a date, "is free"), you get a plain warning, e.g. "Heads up: your reply to Ada says ₦70,000 but your price list says ₦60,000.", with **[Send anyway] [Change it]**. You're the authority on your prices and dates; nothing is sent until you choose.
- **Ignore**: "Okay, ignored. Ada won't get a reply from me."
- **Photos and voice notes**: you get the customer's photo, voice note or document forwarded to your chat, followed by the message with buttons ("Ada sent a photo 📷"). Swipe right on the photo to reply to that customer.
- **Is a date free?** When a customer asks about one specific date, the message asks "Is Saturday 19th free?" with **[Yes, free] [No, booked] [Reply]**. Yes sends "Good news, Saturday 19th is free! Want me to hold it?" (plus your deposit, if your profile has one). "Tomorrow" or "this Saturday" is turned into the real date; "this weekend" becomes "that date"; No sends "Sorry, Saturday 19th is already booked. Do you have another date in mind?". Reply lets you type your own.
- **"Ok, thanks"**: when a customer only says thanks, ok, 👍 and the like after you've answered, nothing happens: no message to you and no reply to them.
- No buttons? Type 1, 2 or 3 for the first, second or third button of the latest message (or swipe onto a message and type the number). "help" explains this in two lines.

Each message has its own buttons, so you can answer them in any order. Tapping an old button for a customer that's finished says "That one's already done ✅". If a customer writes again before you've answered, you get their newest message and the old one's buttons say it was replaced. Only `OWNER_WA_NUMBER` can do any of this: buttons and commands from other numbers are ignored and logged, and treated as normal customer messages.

Sends still follow `SEND_MODE` (dry-run sends nothing) and the customer's 24-hour window. WhatsApp's 24-hour rule applies to your chat too: if you haven't messaged the business number in the last 24 hours, messages wait until you message it (even just "hi"), then up to 5 come at once. FYIs for auto-replies are skipped while your window is closed. `npm run queue` shows where each customer is and the recent owner chat (in dry-run, the only place to see it).

Test locally:

```bash
npm run simulate -- --owner "hi"                                         # opens your 24h window
npm run simulate -- "How much is the mini portrait?" --name="Ada Test"
npm run simulate -- --owner --button=send                                # or change / ignore / reply / force (Send anyway)
npm run simulate -- --owner "Hi Ada! It's ₦60,000."                      # after change: your reply
npm run queue
```

Conversations, messages, decisions and the queue are stored in `data/lead-handler.db` (ignored by git) and deleted after `RETENTION_DAYS` (30) without activity. Logs never contain message text, names or numbers.

## HubSpot (optional)

Every WhatsApp conversation can show up in your free HubSpot CRM: one contact per customer with their lead bucket and Lead status, a deal for hot leads (with the package price when the customer named one), and a one-line note each time a reply goes out (who sent it, never the text). It only syncs when `SEND_MODE=live`, and it never slows down WhatsApp replies.

1. In HubSpot, create a service key (Development > Keys > Service keys) with the scopes listed in SPEC.md, and put it in `.env` as `HUBSPOT_TOKEN`.
2. `npm run hubspot:setup` once: it creates the two custom contact properties and checks your Lead status options and deal pipeline.
3. Set `HUBSPOT_SYNC=on`.

## Files

- `src/scrub.ts`: removes personal details. The name mapping lives in memory only and is never written to disk.
- `src/classify.ts`: the CLI and the core. `prepare()` + `classify()` take text, not files, and return `ready` or `handoff`, so a server can call them directly.
- `src/guard.ts`: checks the draft in code: invented ₦ amounts, percentages and dates, "already sent"/"is free" claims, AI-sounding phrases, business policies not in the profile (group size, extras, limits, what's included, refunds), 60-word limit, em dashes, emoji count. One retry with the exact fixes; if it still fails, a handoff with a "CHECK THESE:" list.
- `src/timing.ts`: how many days ago the lead and the business last wrote, from the chat timestamps (dd/mm/yyyy).
- `src/eval.ts`: `npm run eval`. Uses a fixed today (2026-11-28) so scores don't change day to day; samples are dated against it.
- `src/transport.ts`: the only code that knows Meta's format: `MetaCloudAdapter` (signature check, payload parsing, sending or dry-run) and `FakeAdapter` for tests.
- `src/webhook.ts`: the server: `GET/POST /webhook`, dedupe, bursts, classify, then send or queue.
- `src/hubspot.ts`, `src/hubspot-setup.ts`: the HubSpot sync and `npm run hubspot:setup`.
- `src/owner.ts`: owner approvals over WhatsApp: each customer's message with its own reply buttons, plain-words warnings, the owner's 24-hour window, and hidden typed shortcuts.
- `src/decide.ts`: when a reply may be sent automatically, the 24-hour rule, and turning stored messages into the chat lines `prepare()` reads.
- `src/store.ts`: SQLite storage and retention.
- `src/server.ts`, `src/simulate.ts`, `src/queue.ts`: `npm run server`, `simulate`, `queue`.
- `src/llm.ts`: the only file that talks to Gemini. Retries, fallback model, per-call timeout, per-message and daily call caps, and the one-line-per-call log. The model client can be swapped (tests use a fake).
- `prompts/classify-v6c.md`: the classification prompt (default): v5 plus the auto-reply fields (`question_type`, `simple`, `confidence`, `topic`); answers only the latest question (no earlier dates, bookings, promises, or payment details unless asked); in an ongoing chat no greeting, varied openings, emoji only now and then. `v1` to `v6b` are kept for comparison.
- `profiles/`: one business profile per file. Keep the `Business name`, `Offer`, `Price range` and `Tone` lines; the prompt uses them. Optional `## Payment details` (bank, account name, account number, or a payment link): replies give them when a lead wants to pay; without it, replies never promise to send them and you're asked to add them. Name a real business's profile `profiles/<name>.local.md` (ignored by git, as it holds bank details) and start the server with `npm run server -- profiles/<name>.local.md`.
- `samples/`: made-up conversations for testing. The first line, `EXPECTED: <bucket>`, is used by eval and removed before scrubbing, so it never reaches the model.
