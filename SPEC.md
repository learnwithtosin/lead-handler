# SPEC: lead-handler v1

## Goal

Turn one quiet lead's conversation into a classification and a draft follow-up that a human approves before sending.

## Users

Small businesses and startups whose leads go quiet after asking a price.

**Out of scope, always:** spam, mass messaging, sending anything without a human approving it, except the webhook server's narrow auto-send (a checked reply that only answers with profile facts, see below).

## v1 flow

`npm run classify -- <conversation.txt> <profile.md>`

1. **Read** the WhatsApp export and the business profile.
2. **Scrub** (`src/scrub.ts`), locally, before any AI call:
   - Phone numbers: Nigerian (`0803 123 4567`, `08031234567`, `+234 803 123 4567`, `234(0)803...`) and international (`+44 20 7946 0958`, `+1 (415) 555-0134`) become `[PHONE n]`.
   - Email addresses become `[EMAIL n]`.
   - Speaker names on `dd/mm/yyyy, hh:mm - Name: message` lines become `Business` (if they match the profile's `Business name`) or `Client 1`, `Client 2`... in order of first appearance. The same names inside message text are replaced too.
   - The placeholder-to-original mapping is kept in memory only, never written to disk.
3. **Classify** (`src/classify.ts`): fill `prompts/classify-v5.md` and send it to Gemini. Placeholders: `{business_name}`, `{offer}`, `{price_range}`, `{tone}` (from the profile's `Business name`, `Offer`, `Price range`, `Tone` lines), `{profile}` (whole profile), `{timing}` (today's date, how many days ago the lead and the business last wrote, and whether the business's last message is unanswered; `--today=YYYY-MM-DD` overrides today) and `{conversation}` (scrubbed chat). If the profile is missing one of those lines, stop with a message naming it.
4. **Validate** the reply as JSON. All five fields are required:
   - `bucket`: one of `hot`, `warm`, `lukewarm`, `cold`, `not_interested`
   - `reason`: non-empty string
   - `objection`: one of `price`, `timing`, `trust`, `none`
   - `next_step`: non-empty string
   - `draft_reply`: non-empty string
   If it's invalid, retry once, telling the model what was wrong. If it's still invalid, hand off (`invalid_json`).
5. **Guard** (`src/guard.ts`) the draft in code. Flags:
   - ₦ amounts, percentages and dates (dd/mm, "14 December", "Dec 14th") not in the profile or the conversation. WhatsApp timestamps don't count as sources.
   - Completed-action claims: "I've sent", "I have sent", "already sent", "is free", "removed", "taken you off", "unsubscribed you", and "is available" when it's about a date or time.
   - Business policies not backed word for word by the profile or the conversation: "up to X people", "maximum"/"minimum", "no limit"/"unlimited", "we allow"/"allowed", "extra person/persons/people/guests/hours" (any people-word backs any other), "refund", "we only"/"only N <thing>", and each item after "includes" or before "is included". General advice (best light, what to wear) isn't checked.
   - Banned phrases (`BANNED` in guard.ts), over 60 words, em dashes, more than one emoji.
   If anything is flagged, retry once listing the exact fixes. If still flagged, hand off (`guard_failed`) with the failed draft as context and "CHECK THESE:".
6. **Outcome**: `ready` (the draft passed every check) or `handoff` (code + one-sentence reason for the owner). `classify()` never throws for AI problems and never marks an unchecked draft as ready.
7. **Print**: for `ready`, the JSON (still scrubbed) and the draft with clients' first names put back locally ("Hi Zed and Yemi"), labelled as needing approval. For `handoff`, "HANDOFF TO OWNER (<code>): <reason>", plus the failed draft as context only if there is one. Exit code 0 ready, 2 handoff, 1 bad input.

## AI limits and logging (`src/llm.ts`)

- Models: `GEMINI_MODEL` (default `gemini-3.8-flash`), `GEMINI_FALLBACK_MODEL` (default `gemini-flash-lite-latest`, `none` to skip).
- On busy (429/503) or timeout: retry the main model once after 2 s, then the fallback once. Other errors (bad key, wrong model name, bad request) aren't retried.
- Per-call timeout: `LLM_CALL_TIMEOUT_SECONDS` (default 30). The request is cancelled.
- Per-message cap: `LLM_MAX_CALLS_PER_MESSAGE` (default 4), shared by retries, fallback, the JSON retry and the guard retry. Reached: handoff `call_limit`.
- Daily cap: `LLM_DAILY_CALL_LIMIT` (default 200), counted per local date in `LLM_USAGE_FILE` (default `data/llm-usage.json`, ignored by git, numbers only). Reached: handoff `daily_limit` without calling the AI. One process at a time.
- Logs: one line per model call to stderr: `<ISO time> llm_call model=<m> latency_ms=<n> result=ok|fail reason=<code>`, plus `classify` lines for retries and the outcome. Codes only, never message text, error messages or customer details.

Handoff codes: `missing_key`, `config`, `daily_limit`, `call_limit`, `timeout`, `busy`, `rate_limited`, `auth`, `model_not_found`, `bad_request`, `empty_response`, `invalid_json`, `guard_failed`, `error`.

## WhatsApp webhook server (Stage 3)

`npm run server [-- <profile.md>]`. Tested locally with `npm run simulate`; not yet connected to Meta.

- **Transport** (`src/transport.ts`): `parseIncoming(body) -> messages[]`, `sendText(to, text)`, `verifySignature(rawBody, header)`. `MetaCloudAdapter` (Cloud API format) and `FakeAdapter` (tests). `SEND_MODE=dry-run` (default) only logs `wa_send mode=dry-run to=<hash> length=<n> result=would_send`; the hash is an HMAC of the number keyed with the app secret. `live` needs `WA_ACCESS_TOKEN` and `WA_PHONE_NUMBER_ID`.
- **HTTP** (`src/webhook.ts`): `GET /webhook` answers Meta's handshake (`hub.mode=subscribe`, `hub.verify_token` = `WA_VERIFY_TOKEN`, echoes `hub.challenge`; else 403). `POST /webhook` checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `WA_APP_SECRET`; else 401), answers 200 at once, then processes. Bodies over 1 MB: 413. Status updates are ignored.
- **Dedupe**: message IDs are kept in `seen_messages`; a repeat is dropped.
- **Bursts**: each customer message restarts that customer's `BURST_WAIT_SECONDS` (8) timer; when it ends, the whole burst is processed once. One run per conversation at a time. If the customer writes again while the AI is working, that result is dropped (`superseded`) and the new burst covers everything. On startup, unprocessed messages are picked up again.
- **Classify**: stored messages become timestamped chat lines (`dd/mm/yyyy, hh:mm - <name>: <text>`, one line per message) and go through the existing `prepare()` (scrub, timing) and `classify()`. Any non-text message in the burst: handoff `non_text` without calling the AI.
- **Auto-send switch**: `AUTO_SEND=false` (default) queues every result, even in live mode; a draft that would have been sent is queued as `draft` / `auto_send_off`. The rules below apply only with `AUTO_SEND=true`.
- **Decide** (`src/decide.ts`): send only if the outcome is `ready` (no guard flags), nothing below matches, and the customer's last message is under 24 hours old. Otherwise queue:
  - `handoff` (classify's handoff codes, `non_text`, `send_failed`): the owner replies.
  - `draft`: a ready draft held because the customer's messages since the business last wrote, or the draft, are about `availability` (dates, days, booking, slots), `negotiation` (discounts, "too expensive", instalments, or objection `price`), `complaint`, `opt_out` (stop, unsubscribe, or bucket `not_interested`), or `follow_up` (the draft promises to check, confirm or send something).
  - `needs_template`: the 24-hour window has closed, whatever the outcome. Free text is never sent then.
  Processed messages are marked before sending, so a crash can't send twice. A failed send is queued as `send_failed`.
- **Storage** (`src/store.ts`, `data/lead-handler.db`): `conversations` (the number, stored only here because it's needed to reply, plus the WhatsApp name), `messages` (customer and sent business turns), `decisions` (action, kind, code, bucket, objection; no text), `owner_queue` and `seen_messages`. `RETENTION_DAYS` (30): conversations with no activity for that long are deleted with everything in them, on startup and daily.
- **Logs**: `webhook`, `message`, `burst`, `decision`, `wa_send`, `retention`, `server` lines with ids, counts and codes only.
- **No WhatsApp name**: the draft greets without a name ("Hi!", not "Hi Customer!").
- **TODO (WhatsApp Coexistence)**: when the owner also replies from the WhatsApp Business app, store those replies from `smb_message_echoes` webhooks as business turns, so the history the AI sees is complete. Today only customer messages and the server's own replies are stored.
- `npm run queue` prints open queue items for the owner (with name and number). `npm run simulate -- "<message>" [--from=] [--name=] [--type=image]` posts a signed Meta-format payload to `127.0.0.1:PORT`.

## Owner approvals over WhatsApp (Stage 4)

`src/owner.ts`. Owner: `OWNER_WA_NUMBER`. Numbers are compared as digits-only E.164 (`+234 803...`, `234803...`, `0803...` and `234(0)803...` all match; a leading 0 means Nigeria, `DEFAULT_COUNTRY_CODE`). Unset: no nudges (items marked `not_configured`), no commands, a `server warning=owner_not_configured` line.

- **Routing**: a message from the owner is never stored as a customer conversation or sent to the AI; it's handled at once (no burst wait), after dedupe. A message from anyone else that looks like a command is logged `owner_cmd result=ignored_not_owner` and handled as a normal customer message.
- **Nudge**: for each new queue item: `#N <first name> · <bucket> · <kind> (<code>)`, the customer's last message (one line, max 150 characters), then the draft and `Reply: ok N / edit N <new text> / skip N`. No draft: "reply to <name> yourself, or edit N <text>". `needs_template`: "use a template in WhatsApp Manager, then skip N". No WhatsApp name: `+<number>`.
- **Supersede**: any new result for a conversation (queued or sent) closes its older open items as `superseded`.
- **Owner window**: the owner's last message time is kept in `owner_state`. Under 24 hours: the nudge is sent. Otherwise it isn't; the item's `nudge_status` is `needs_owner_template` and it's logged. When the owner next writes, waiting nudges (and failed ones) are sent, oldest first, at most 5, then "…and N more".
- **Commands** (owner only, any case, `#N` works):
  - `ok N`: send the draft as is, then close (`sent`). No draft: asks for `edit`. A draft that failed the guard: lists the failures and offers `force N`.
  - `edit N <text>`: `checkDraft()` against the profile and the conversation. Fails: reply with the failures and "Send anyway: force N"; nothing sent; the text is kept as `pending_edit`. Passes: send, close (`edited`).
  - `force N`: send the `pending_edit`, close (`edited`).
  - `skip N`: close (`skipped`) without sending.
  - `help`: the list. Anything else: a hint. Unknown item: "No open item #N". Closed: "#N is already closed (<resolution>)".
  - Sending obeys `SEND_MODE` and the customer's 24-hour window (closed: not sent, item stays open). A failed send keeps the item open. A sent reply is stored as a business turn and a `sent` decision with code `owner_sent` / `owner_edited`.
- **Storage**: `owner_queue` gains `nudge_status`, `nudged_at`, `resolution`, `closed_at`, `pending_edit` (added to existing databases on startup). `owner_state` (owner's last message time). `owner_chat` (both directions, shown by `npm run queue`; deleted after `RETENTION_DAYS`).
- **Logs**: `nudge item=N result=sent|needs_owner_template|failed|not_configured`, `owner_cmd cmd=<cmd> item=N result=<code>`. No text, names or numbers.
- **Simulator**: `npm run simulate -- --owner "ok 1"` sends as `OWNER_WA_NUMBER`; `--from=` accepts any of the number formats.
- **TODO (utility template)**: send nudges with an approved WhatsApp utility template when the owner's window is closed, so they don't have to message the business number every day.
- **TODO (backup channel)**: a separate Telegram bot for owner nudges and commands, as a backup to WhatsApp. Not the existing Telegram setup.

## Eval

`npm run eval [-- <prompt.md> [<profile.md>]]` runs every `samples/*.txt`, compares the bucket with the sample's `EXPECTED: <bucket>` first line, and prints a table (file, expected, got, ✅/❌, guard flags), the score (e.g. "9/10"), then each sample's reason, flags and draft. It waits 2 seconds between model calls and uses a fixed today (2026-11-28, or `--today=`).
Also shown: **status** (`ready` or `handoff:<code>`), drafts ready out of total, and **register**, a two-way language check for review (not scored): `pidgin: ok` / `pidgin: MISSING` for leads who wrote in Pidgin, `english: ok` / `english: PIDGIN LEAK` for leads who didn't. Eval stops early on handoffs that would repeat for every sample (missing key, bad config, daily limit, bad key, wrong model).

If `.env` or `GEMINI_API_KEY` is missing, hand off with: "Copy .env.example to .env and add your Gemini key."

## Not in v1

HubSpot, Telegram, batch runs. Owner nudges over WhatsApp are Stage 4 (above); a Telegram backup is a TODO.
