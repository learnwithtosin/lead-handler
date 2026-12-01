# SPEC: lead-handler v1

## Goal

Turn one quiet lead's conversation into a classification and a draft follow-up that a human approves before sending.

## Users

Small businesses and startups whose leads go quiet after asking a price.

**Out of scope, always:** spam, mass messaging, sending anything without a human approving it.

## v1 flow

`npm run classify -- <conversation.txt> <profile.md>`

1. **Read** the WhatsApp export and the business profile.
2. **Scrub** (`src/scrub.ts`), locally, before any AI call:
   - Phone numbers: Nigerian (`0803 123 4567`, `08031234567`, `+234 803 123 4567`, `234(0)803...`) and international (`+44 20 7946 0958`, `+1 (415) 555-0134`) become `[PHONE n]`.
   - Email addresses become `[EMAIL n]`.
   - Speaker names on `dd/mm/yyyy, hh:mm - Name: message` lines become `Business` (if they match the profile's `Business name`) or `Client 1`, `Client 2`... in order of first appearance. The same names inside message text are replaced too.
   - The placeholder-to-original mapping is kept in memory only, never written to disk.
3. **Classify** (`src/classify.ts`): fill `prompts/classify-v4.md` and send it to Gemini. Placeholders: `{business_name}`, `{offer}`, `{price_range}`, `{tone}` (from the profile's `Business name`, `Offer`, `Price range`, `Tone` lines), `{profile}` (whole profile), `{timing}` (today's date, how many days ago the lead and the business last wrote, and whether the business's last message is unanswered; `--today=YYYY-MM-DD` overrides today) and `{conversation}` (scrubbed chat). If the profile is missing one of those lines, stop with a message naming it.
4. **Validate** the reply as JSON. All five fields are required:
   - `bucket`: one of `hot`, `warm`, `lukewarm`, `cold`, `not_interested`
   - `reason`: non-empty string
   - `objection`: one of `price`, `timing`, `trust`, `none`
   - `next_step`: non-empty string
   - `draft_reply`: non-empty string
   If it's invalid, retry once, telling the model what was wrong. If it's still invalid, print a friendly error.
5. **Guard** (`src/guard.ts`) the draft in code. Flags:
   - ₦ amounts, percentages and dates (dd/mm, "14 December", "Dec 14th") not in the profile or the conversation. WhatsApp timestamps don't count as sources.
   - Completed-action claims: "I've sent", "I have sent", "already sent", "is free", "removed", "taken you off", "unsubscribed you", and "is available" when it's about a date or time.
   - Business policies not backed word for word by the profile or the conversation: "up to X people", "maximum"/"minimum", "no limit"/"unlimited", "we allow"/"allowed", "extra person/hours", "refund", "we only"/"only N <thing>", and each item after "includes" or before "is included". General advice (best light, what to wear) isn't checked.
   - Banned phrases (`BANNED` in guard.ts), over 60 words, em dashes, more than one emoji.
   If anything is flagged, retry once listing the exact fixes. If still flagged, print "CHECK THESE:" above the draft.
6. **Print** the JSON (still scrubbed) and the draft reply with clients' first names put back locally ("Hi Zed and Yemi"), labelled as needing approval.

## Eval

`npm run eval [-- <prompt.md> [<profile.md>]]` runs every `samples/*.txt`, compares the bucket with the sample's `EXPECTED: <bucket>` first line, and prints a table (file, expected, got, ✅/❌, guard flags), the score (e.g. "9/10"), then each sample's reason, flags and draft. It waits 2 seconds between model calls and uses a fixed today (2026-11-28, or `--today=`).
Extra column, for review rather than scoring: **register** (for leads who wrote in Pidgin, whether the draft has Pidgin words). Policy statements are guard flags now, so they show in the **guard flags** column.

If `.env` or `GEMINI_API_KEY` is missing, print: "Copy .env.example to .env and add your Gemini key."

## Not in v1

HubSpot, Telegram, sending messages, storing conversations, batch runs.
