# lead-handler

Helps small businesses and startups follow up with leads who went quiet after asking for a price.

You give it a lead's WhatsApp conversation and your business profile. It:

1. Removes personal details (phone numbers, emails, names) before anything leaves your machine.
2. Asks Gemini to sort the lead into a bucket (hot, warm, lukewarm, cold, not interested) and name the main objection (price, timing, trust, none).
3. Prints the result as JSON (bucket, reason, objection, next step) plus a draft reply **for you to read, edit and send yourself**.

Nothing is ever sent to the lead automatically.

## Who it's for

- Small businesses and startups whose leads ask "how much?" and then stop replying.

## Not for

- Spam or mass messaging.
- Sending messages without a human approving them first.

## Setup

```bash
npm install
cp .env.example .env   # then fill in GEMINI_API_KEY and GEMINI_MODEL
```

## Use

```bash
npm run classify -- samples/lukewarm.txt profiles/example-photographer.md
npm run eval     # runs every sample, prints expected vs got and a score (one Gemini call each, plus retries)
npm run eval -- prompts/classify-v1.md   # same, with the old prompt for comparison
npm test         # scrubber, guard and validation tests (no API calls)
npm run typecheck
```

The conversation file must be a WhatsApp export (`dd/mm/yyyy, hh:mm - Name: message`).
The speaker whose name matches `Business name` in the profile is labelled `Business`; everyone else becomes `Client 1`, `Client 2`, and so on.

## Files

- `src/scrub.ts`: removes personal details. The name mapping lives in memory only and is never written to disk.
- `src/classify.ts`: the CLI. Scrubs, calls Gemini, checks the JSON and the draft.
- `src/guard.ts`: checks the draft in code: invented ₦ amounts, percentages and dates, "already sent"/"is free" claims, AI-sounding phrases, 60-word limit, em dashes, emoji count. One retry with the exact fixes, then a "CHECK THESE:" list above the draft.
- `src/eval.ts`: `npm run eval`.
- `src/llm.ts`: the only file that talks to Gemini (retries and fallback model, copied from PostPilot).
- `prompts/classify-v2.md`: the classification prompt (default). `classify-v1.md` is kept for comparison.
- `profiles/`: one business profile per file. Keep the `Business name`, `Offer`, `Price range` and `Tone` lines; the prompt uses them.
- `samples/`: made-up conversations for testing. The first line, `EXPECTED: <bucket>`, is used by eval and removed before scrubbing, so it never reaches the model.
