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

- **sends** the draft (dry-run: logs "would send"), only with `AUTO_SEND=true` (default `false`: everything is queued) and only if the draft passed every check, the customer wrote in the last 24 hours, and neither the customer nor the draft touches dates/availability, prices being negotiated or discounts, complaints, opting out, or a promise to check something; or
- **queues it for you** (`npm run queue`): `HANDOFF` (reply yourself: the AI failed, a photo/voice note, or a send failed), `DRAFT TO APPROVE` (a checked draft that needs you, e.g. about availability), or `NEEDS A TEMPLATE` (the customer's last message is over 24 hours old, so WhatsApp only allows a template).

### Approving from WhatsApp

Set `OWNER_WA_NUMBER` in `.env`. Each new queue item is sent to that number as a short nudge:

```
#12 Ada · warm · draft to approve (availability)
Ada: "Are you free on Saturday 14th?"
Draft: "Hi Ada! Let me check Saturday for you..."
Reply: ok 12 / edit 12 <new text> / skip 12
```

Reply from that number (commands from any other number are ignored and logged, and treated as normal customer messages):

- `ok 12`: send the draft to the customer.
- `edit 12 <text>`: send your text instead. It's checked first (invented prices or dates, "is free", AI phrases...); if a check fails you get the list and nothing is sent.
- `force 12`: send your last edit for 12 anyway. You're the authority on your prices and dates; the checks are there for AI drafts.
- `skip 12`: close it without sending.
- `help`: the list.

Sends still follow `SEND_MODE` (dry-run sends nothing) and the customer's 24-hour window. A newer result for the same customer closes the older item, so you can't approve a stale draft.

WhatsApp's 24-hour rule applies to your chat too: if you haven't messaged the business number in the last 24 hours, nudges wait and go out (up to 5 at a time) the next time you message it, even just "hi". `npm run queue` shows each item's nudge status and the recent owner chat (in dry-run, that's the only place to see the replies).

Test locally:

```bash
npm run simulate -- --owner "hi"                                         # opens your 24h window
npm run simulate -- "How much is the mini portrait?" --name="Ada Test"
npm run simulate -- --owner "ok 1"
npm run queue
```

Conversations, messages, decisions and the queue are stored in `data/lead-handler.db` (ignored by git) and deleted after `RETENTION_DAYS` (30) without activity. Logs never contain message text, names or numbers.

## Files

- `src/scrub.ts`: removes personal details. The name mapping lives in memory only and is never written to disk.
- `src/classify.ts`: the CLI and the core. `prepare()` + `classify()` take text, not files, and return `ready` or `handoff`, so a server can call them directly.
- `src/guard.ts`: checks the draft in code: invented ₦ amounts, percentages and dates, "already sent"/"is free" claims, AI-sounding phrases, business policies not in the profile (group size, extras, limits, what's included, refunds), 60-word limit, em dashes, emoji count. One retry with the exact fixes; if it still fails, a handoff with a "CHECK THESE:" list.
- `src/timing.ts`: how many days ago the lead and the business last wrote, from the chat timestamps (dd/mm/yyyy).
- `src/eval.ts`: `npm run eval`. Uses a fixed today (2026-11-28) so scores don't change day to day; samples are dated against it.
- `src/transport.ts`: the only code that knows Meta's format: `MetaCloudAdapter` (signature check, payload parsing, sending or dry-run) and `FakeAdapter` for tests.
- `src/webhook.ts`: the server: `GET/POST /webhook`, dedupe, bursts, classify, then send or queue.
- `src/owner.ts`: owner approvals over WhatsApp: nudges, the owner's 24-hour window, and the ok/edit/force/skip/help commands.
- `src/decide.ts`: when a reply may be sent automatically, the 24-hour rule, and turning stored messages into the chat lines `prepare()` reads.
- `src/store.ts`: SQLite storage and retention.
- `src/server.ts`, `src/simulate.ts`, `src/queue.ts`: `npm run server`, `simulate`, `queue`.
- `src/llm.ts`: the only file that talks to Gemini. Retries, fallback model, per-call timeout, per-message and daily call caps, and the one-line-per-call log. The model client can be swapped (tests use a fake).
- `prompts/classify-v5.md`: the classification prompt (default). `v1` to `v4` are kept for comparison.
- `profiles/`: one business profile per file. Keep the `Business name`, `Offer`, `Price range` and `Tone` lines; the prompt uses them.
- `samples/`: made-up conversations for testing. The first line, `EXPECTED: <bucket>`, is used by eval and removed before scrubbing, so it never reaches the model.
