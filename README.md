# lead-handler

Helps small businesses and startups follow up with leads who went quiet after asking for a price.

You give it a lead's WhatsApp conversation and your business profile. It:

1. Removes personal details (phone numbers, emails, names) before anything leaves your machine.
2. Asks Gemini to sort the lead into a bucket (hot, warm, lukewarm, cold, not interested) and name the main objection (price, timing, trust, none).
3. Prints the result as JSON (bucket, reason, objection, next step) plus a draft reply **for you to read, edit and send yourself**.
4. If the AI fails for any reason (timeout, busy, bad answer, a draft that keeps failing the checks, a limit reached), it hands the lead back to you with a short reason instead. An unchecked draft is never shown as ready.

Nothing is ever sent to the lead automatically.

## Who it's for

- Small businesses and startups whose leads ask "how much?" and then stop replying.

## Not for

- Spam or mass messaging.
- Sending messages without a human approving them first.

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

## Files

- `src/scrub.ts`: removes personal details. The name mapping lives in memory only and is never written to disk.
- `src/classify.ts`: the CLI and the core. `prepare()` + `classify()` take text, not files, and return `ready` or `handoff`, so a server can call them directly.
- `src/guard.ts`: checks the draft in code: invented ₦ amounts, percentages and dates, "already sent"/"is free" claims, AI-sounding phrases, business policies not in the profile (group size, extras, limits, what's included, refunds), 60-word limit, em dashes, emoji count. One retry with the exact fixes; if it still fails, a handoff with a "CHECK THESE:" list.
- `src/timing.ts`: how many days ago the lead and the business last wrote, from the chat timestamps (dd/mm/yyyy).
- `src/eval.ts`: `npm run eval`. Uses a fixed today (2026-11-28) so scores don't change day to day; samples are dated against it.
- `src/llm.ts`: the only file that talks to Gemini. Retries, fallback model, per-call timeout, per-message and daily call caps, and the one-line-per-call log. The model client can be swapped (tests use a fake).
- `prompts/classify-v5.md`: the classification prompt (default). `v1` to `v4` are kept for comparison.
- `profiles/`: one business profile per file. Keep the `Business name`, `Offer`, `Price range` and `Tone` lines; the prompt uses them.
- `samples/`: made-up conversations for testing. The first line, `EXPECTED: <bucket>`, is used by eval and removed before scrubbing, so it never reaches the model.
