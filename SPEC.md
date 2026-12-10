# SPEC: lead-handler v1

## Goal

Turn one quiet lead's conversation into a classification and a draft follow-up that a human approves before sending.

## Users

Small businesses and startups whose leads go quiet after asking a price.

**Out of scope, always:** spam, mass messaging, sending anything without a human approving it, except the webhook server's narrow auto-reply to simple questions (a checked reply that only answers with profile facts, see below).

## v1 flow

`npm run classify -- <conversation.txt> <profile.md>`

1. **Read** the WhatsApp export and the business profile.
2. **Scrub** (`src/scrub.ts`), locally, before any AI call:
   - Phone numbers: Nigerian (`0803 123 4567`, `08031234567`, `+234 803 123 4567`, `234(0)803...`) and international (`+44 20 7946 0958`, `+1 (415) 555-0134`) become `[PHONE n]`.
   - Email addresses become `[EMAIL n]`.
   - Speaker names on `dd/mm/yyyy, hh:mm - Name: message` lines become `Business` (if they match the profile's `Business name`) or `Client 1`, `Client 2`... in order of first appearance. The same names inside message text are replaced too.
   - The placeholder-to-original mapping is kept in memory only, never written to disk.
3. **Classify** (`src/classify.ts`): fill `prompts/classify-v6c.md` and send it to Gemini (v6b: payment details only from the profile's `## Payment details`, given exactly, never promised if missing; v6c: answer only the latest question, no greeting in an ongoing chat, vary openings, emoji only now and then, follow the Tone line). Placeholders: `{business_name}`, `{offer}`, `{price_range}`, `{tone}` (from the profile's `Business name`, `Offer`, `Price range`, `Tone` lines), `{profile}` (whole profile), `{timing}` (today's date, how many days ago the lead and the business last wrote, and whether the business's last message is unanswered; `--today=YYYY-MM-DD` overrides today) and `{conversation}` (scrubbed chat). If the profile is missing one of those lines, stop with a message naming it.
4. **Validate** the reply as JSON. All five fields are required:
   - `bucket`: one of `hot`, `warm`, `lukewarm`, `cold`, `not_interested`
   - `reason`: non-empty string
   - `objection`: one of `price`, `timing`, `trust`, `none`
   - `next_step`: non-empty string
   - `draft_reply`: non-empty string
   If it's invalid, retry once, telling the model what was wrong. If it's still invalid, hand off (`invalid_json`).
5. **Guard** (`src/guard.ts`) the draft in code. Flags:
   - ₦ amounts, percentages and dates (dd/mm, "14 December", "Dec 14th") not in the profile or the conversation. WhatsApp timestamps don't count as sources.
   - Amounts worked out from those facts pass: a percentage × an amount (50% deposit of ₦60,000 = ₦30,000), the rest (balance ₦30,000), an amount × a count written in the draft or chat ("2 extra people", "two sessions", "×2") and an amount + amount × that count (₦60,000 + 2 × ₦10,000 = ₦80,000). Counts 1 to 20, and only when written down, so an invented ₦70,000 with no count is still flagged.
   - Account-like numbers (8+ digits) not in the profile or conversation (`account`): a wrong account number would send money elsewhere.
   - AI drafts only (the guard is given the reply context: the lead's messages since the business last wrote, the business's last message, and whether the business replied within 24 hours before the lead's latest message, from the chat timestamps):
     - `extra`: deposit/balance terms, account or bank wording, "pay to", or the profile's account number when the lead's latest messages don't mention paying, booking, the deposit, an account or a transfer. Answer only the latest question.
     - `greeting`: "Hi / Hello / Hey / Good morning… / Dear" at the start of a follow-up (the business replied within 24h).
     - `emoji`: any emoji when the business's last message had one (on top of the 1-emoji limit).
     - `repeat`: the same first two words as the business's last message.
   - With no `## Payment details` section in the profile: promises to send payment, account or bank details ("I'll send the payment details now", "payment details are coming").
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
- **Auto-reply switch (Stage 4c)**: `AUTO_REPLY=simple` (default) or `off`. `off` queues every result; a draft that would have been sent is queued as `draft` / `auto_reply_off`. `AUTO_SEND` is no longer accepted: the server refuses to start and says to use `AUTO_REPLY`, so an old `.env` can't silently start auto-replying.
- **Classify output (prompt v6)**: adds `question_type` (`price`, `included`, `location`, `booking`, `payment`, `turnaround`, `portfolio`, `availability`, `negotiation`, `complaint`, `custom`, `opt_out`, `other`, `none`), `simple` (bool), `confidence` (`high`/`low`) and `topic` (a few words, for the FYI). Missing or invalid values default to `other` / `false` / `low` (never auto-replied, no retry spent); older prompts still parse.
- **Decide** (`src/decide.ts`): send only if `AUTO_REPLY=simple`, the outcome is `ready` (no guard flags), nothing below matches, and the customer's last message is under 24 hours old. Otherwise queue:
  - `handoff` (classify's handoff codes, `non_text`, `send_failed`): the owner replies.
  - `draft`: a ready draft held because the customer's messages since the business last wrote, or the draft, are about `availability` (dates, days, booking, slots), `negotiation` (discounts, "too expensive", instalments, or objection `price`), `complaint`, `opt_out` (stop, unsubscribe, or bucket `not_interested`), `draft_date` (the draft mentions any date or day: weekdays, today/tomorrow/weekend, months, "19th", "19/12"; it can pull one in from older history even when the customer only asked the price), or `follow_up` (the draft promises to check, confirm or send something: "let me check", "I'm checking", "checking now", "I'll get back", "will confirm") (code rules); or the AI's `question_type` is `availability`, `negotiation`, `complaint`, `custom` or `opt_out`; or it isn't one of the seven simple types or `simple` is false (`not_simple`); or `confidence` isn't `high` (`low_confidence`); or the draft has an amount, date, percentage, claim or policy not in the profile alone (`not_in_profile`; the guard also accepts the conversation, an auto-reply may not).
  - `needs_template`: the 24-hour window has closed, whatever the outcome. Free text is never sent then.
  Processed messages are marked before sending, so a crash can't send twice. A failed send is queued as `send_failed`.
- **Storage** (`src/store.ts`, `data/lead-handler.db`): `conversations` (the number, stored only here because it's needed to reply, plus the WhatsApp name), `messages` (customer and sent business turns), `decisions` (action, kind, code, bucket, objection; no text), `owner_queue` and `seen_messages`. `RETENTION_DAYS` (30): conversations with no activity for that long are deleted with everything in them, on startup and daily.
- **Logs**: `webhook`, `message`, `burst`, `decision`, `wa_send`, `retention`, `server` lines with ids, counts and codes only.
- **No WhatsApp name**: the draft greets without a name ("Hi!", not "Hi Customer!").
- **TODO (WhatsApp Coexistence)**: when the owner also replies from the WhatsApp Business app, store those replies from `smb_message_echoes` webhooks as business turns, so the history the AI sees is complete. Today only customer messages and the server's own replies are stored.
- `npm run queue` prints open queue items for the owner (with name and number). `npm run simulate -- "<message>" [--from=] [--name=] [--type=image]` posts a signed Meta-format payload to `127.0.0.1:PORT`.

## Owner approvals over WhatsApp (Stages 4, 4b and 4c)

`src/owner.ts`. Owner: `OWNER_WA_NUMBER`. Numbers are compared as digits-only E.164 (`+234 803...`, `234803...`, `0803...` and `234(0)803...` all match; a leading 0 means Nigeria, `DEFAULT_COUNTRY_CODE`). Unset: no nudges (items marked `not_configured`), no commands, a `server warning=owner_not_configured` line.

- **Routing**: a message from the owner is never stored as a customer conversation or sent to the AI; it's handled at once (no burst wait), after dedupe. A message from anyone else that looks like a command is logged `owner_cmd result=ignored_not_owner` and handled as a normal customer message.
- **In parallel (Stage 4c)**: every new item is sent to the owner as soon as it's created (owner window permitting), each with its own buttons. No "current item" and no queue position.
- **FYI (Stage 4c)**: after an auto-reply, `OWNER_FYI=each` (default) sends, with `OWNER_FYI_DETAIL=short` (default), one line: `✅ Auto-replied to <name>: <Topic> (<first ₦ amount in the reply>)` (dry-run: `✅ Test mode: would have auto-replied to …`); with `full`, `<name> asked about <topic>. I replied: "<reply>" ✅` (dry-run: `Test mode: I would have replied`). No buttons. `topic` comes from the AI (names restored), else a phrase for the question type. Skipped (logged `fyi result=needs_owner_template`) when the owner's window is closed; not caught up later. `off`: none. TODO: `OWNER_FYI=daily`, one summary a day.
- **Nudge**: interactive "button" message (Cloud API, max 3 buttons, body max 1024 characters). No item numbers shown. `New message from <first name> 👋`, the customer's last message in quotes (one line, max 150 characters) or, if it wasn't text, plain words (`Ada sent a photo 📷`, `a voice note 🎤`, `a video 🎥`, `a document`, `a sticker`, `their location 📍`, `a contact card`), then:
  - a draft: `Suggested reply:` + the draft, buttons [Send] [Change it] [Ignore];
  - no draft: "I didn't write a reply for this one. Tap Reply to type your answer.", buttons [Reply] [Ignore];
  - (any of the above) when the profile has no `## Payment details` and the customer's messages since the business last wrote say they want to pay ("I want to pay", "how do I pay", "send your account details", "make I pay"…): `<name> wants to pay. Add your payment details to the profile or type them in.` right after their message;
  - `needs_template`: "It's been over 24 hours since <name> wrote…", button [Done].
  - No WhatsApp name: `+<number>`.
  Button IDs carry the item (`send:12`, `change:12`, `ignore:12`, `reply:12`, `force:12`, `done:12`), so a late tap acts on the right item; a closed item gets "That one's already done ✅" (superseded: "<name> sent a newer message, so I've replaced this one."). If WhatsApp refuses the buttons, the same text is sent with "Reply 1 for Send, 2 for Change it or 3 for Ignore." Typing 1/2/3 picks the matching button of the message the owner swiped onto, else of the last button message.
- **Media forwarding**: before the nudge, the customer's photos, voice notes, videos, documents and stickers since the business last wrote (at most 3, newest) are re-sent to the owner (`Transport.forwardMedia`: GET `/<media-id>` for the URL, download it with the token, upload to `/<phone-number-id>/media`, send). Each is kept in `owner_chat` with the item, so swiping a reply onto the photo answers that customer. Log `media_forward item=N type=<type> result=sent|failed`. A failure is only logged; the nudge still goes with the plain words. Only when the owner's window is open (as for the nudge). Dry-run never calls Meta. Media IDs are stored on the message (`messages.media_id`).
- **Availability (Stage 4d)**: an item with code `availability` (code rule or the AI's `question_type`) whose customer messages since the business last wrote name exactly one date (`customerDate()`: "Saturday 19th", "19/12", "Dec 19", "this weekend"; short weekday forms only next to a day number) is nudged as `New message from Ada 👋 / "<message>" / Is Saturday 19th free?` with **[Yes, free] [No, booked] [Reply]** (`free:<item>`, `booked:<item>`, `reply:<item>`). Yes: `Good news, <date> is free! Want me to hold it?` plus ` A <N>% deposit secures the date.` only if the profile states a deposit percentage. No: `Sorry, <date> is already booked. Do you have another date in mind?`. Relative dates (`today`, `tonight`, `tomorrow`, `[this|next] <weekday>`) are worked out from the customer's last message time in Africa/Lagos and written as `Saturday 5th` (month added if it's a different month); "this Saturday" can be today, "next Saturday" and a bare "Saturday" mean the first one after today. The nudge then reads `Is Saturday 5th (they said "this Saturday") free?`. "this/next weekend" isn't one day: the nudge reads `Is "this weekend" free?` and the reply says `that date`. The reply runs the owner fact checks, except the "is free" claim the owner just confirmed; the customer's 24h window and `SEND_MODE` apply as for any send. Resolutions `yes_free` / `no_booked`, decision codes `owner_yes_free` / `owner_no_booked`. No date or several dates: the usual buttons, and a stray `free`/`booked` falls back to Reply.
- **No reply needed (Stage 4d)**: before any AI call, if the business wrote last, its last message didn't ask anything (no `?`), and every customer message since only acknowledges (`isAcknowledgement()`: "ok", "thanks", "alright", "noted", "I'll be waiting", "ok o", "no wahala", "e don do", "thanks ma/sir", "ok boss", "God bless", emoji only with any skin tone…; no `?`, no other words) or is a reaction/sticker, the messages are marked processed with decision `no_reply_needed`: no draft, no nudge, no auto-reply, no FYI. Logged `decision conv=N action=no_reply_needed`. A "thanks" that opens a conversation goes through as usual.
- **Swipe-replies (Stage 4c)**: every message to the owner is kept in `owner_chat` with the WhatsApp ID the send returned (Meta's `messages[0].id`; dry-run makes one up). An owner message with `context.id` (a swipe-reply) is routed to that message's item: text is the reply for that customer (a bare "ok"/"yes"/"send"/"👍" on a message they haven't tapped Change it for means Send). Without a swipe, text goes to the item whose Change it / Reply was tapped most recently (`owner_state.typing_items`, most recent last), then the one before. With nothing awaiting a reply: "You have N customers waiting…" or the idle message. Confirmations and warnings always name the customer.
- **Supersede**: any new result for a conversation (queued or sent) closes its older open items as `superseded`.
- **Owner window**: the owner's last message time is kept in `owner_state`. Under 24 hours: the nudge is sent. Otherwise `nudge_status` is `needs_owner_template` (logged), and waiting nudges (and failed ones) are sent the next time the owner writes, oldest first, at most 5, then "…and N more".
- **Actions** (owner only):
  - **Send**: sends the draft. If the draft fails `findIssues()` (all checks), nothing is sent: a plain-words "Heads up: …" with [Send anyway] [Change it], and the draft is kept as `pending_edit`.
  - **Change it / Reply**: "Type the reply you want to send to <name>." The owner's text is the reply (see Swipe-replies for which customer). Only fact checks apply to the owner's own text (amounts, percentages, dates, "is free"-style claims, policies), not the AI style checks. Fails: "Heads up: your reply to <name> says ₦70,000 but your price list says ₦60,000." (the closest profile amount) with [Send anyway] [Change it]; nothing sent. A lone digit or a photo while typing is never sent.
  - **Send anyway** (`force`): sends `pending_edit`, closes (`edited`, or `sent` if it was the draft).
  - **Ignore**: closes (`skipped`): "Okay, ignored. <name> won't get a reply from me." **Done** (needs_template): closes (`skipped`): "Okay ✅ (<name>)".
  - Sending obeys `SEND_MODE` and the customer's 24-hour window (closed: explained, [Done], item stays open). A failed send: "Sorry, sending to <name> didn't work…" with [Try again] [Ignore]. Success: "Sent to <name> ✅" (dry-run: "Test mode: this would have gone to <name> ✅"). Stored as a business turn and a `sent` decision (`owner_sent` / `owner_edited`).
  - Anything else: "You have N customers waiting for an answer…", or "Hi! No new messages right now. I'll message you here when a customer writes 👍". `help`: two lines with the profile's Business name, no syntax.
  - Hidden shortcuts: `ok N`, `edit N <text>`, `skip N`, `force N` (N from `npm run queue`). Unknown N: "I couldn't find that one."
- **Storage**: `owner_queue` gains `nudge_status`, `nudged_at`, `resolution`, `closed_at`, `pending_edit` (added to existing databases on startup). `owner_state` (owner's last message time, items awaiting a typed reply, last button IDs). `owner_chat` (both directions, with WhatsApp message IDs and button IDs for swipe-replies; shown by `npm run queue`; deleted after `RETENTION_DAYS`).
- **Logs**: `nudge item=N result=sent|needs_owner_template|failed|not_configured`, `fyi result=sent|failed|needs_owner_template`, `owner_cmd cmd=<action>_<button|number|swipe|swipe_number|command|text> item=N result=<code>`, `wa_send … kind=text|buttons`, `decision … action=sent … question=<type>`, and for a queued item in `AUTO_REPLY=simple`, `auto_skip=<why it wasn't auto-replied>`: `rule:<availability|negotiation|complaint|opt_out|draft_date|follow_up>` (code rules), `type:<availability|negotiation|complaint|custom|opt_out>` (the AI's question type), `not_simple`, `low_confidence`, `not_in_profile`, `guard` (the draft failed the checks), `handoff:<code>` (AI failure, photo, failed send…) or `window_closed`. No text, names or numbers.
- **Simulator**: `npm run simulate -- --owner "hi"` sends as `OWNER_WA_NUMBER`; `--owner --button=send` taps a button (`send|change|ignore|reply|force|done`, optionally `:<item>`; no item means the newest open one); swipe-replies can't be simulated (the IDs are only in the database), they're covered by tests; `--from=` accepts any of the number formats.
- **TODO (utility template)**: send nudges with an approved WhatsApp utility template when the owner's window is closed, so they don't have to message the business number every day.
- **TODO (backup channel)**: a separate Telegram bot for owner nudges and commands, as a backup to WhatsApp. Not the existing Telegram setup.

## HubSpot sync (Stage 6)

`src/hubspot.ts`. Every conversation shows up in the business's HubSpot (free CRM). On only with `HUBSPOT_SYNC=on` **and** `SEND_MODE=live` (in dry-run the server logs `hubspot=off_dry_run` and syncs nothing, so simulator customers never reach the CRM). `HUBSPOT_SYNC=on` without `HUBSPOT_TOKEN` refuses to start.

- **Auth**: a HubSpot *service key* (Development > Keys > Service keys); HubSpot stopped new legacy private apps on 26 Oct 2026. Bearer token in `HUBSPOT_TOKEN`. Scopes: `crm.objects.contacts.read`, `crm.objects.contacts.write` (contacts and notes), `crm.objects.deals.read`, `crm.objects.deals.write`, `crm.schemas.contacts.write` (only for `npm run hubspot:setup`; can be removed after).
- **Setup** (`npm run hubspot:setup`, by hand, the only other code that calls HubSpot): creates contact properties `lead_bucket` (dropdown: hot, warm, lukewarm, cold, not_interested) and `whatsapp_number` (unique; contacts are matched on it, not on HubSpot's phone search, which ignores country codes and lags). Checks Lead status has the options below and that `HUBSPOT_PIPELINE` / `HUBSPOT_DEAL_STAGE` exist (listing the right IDs if not). 409 (already exists) counts as done.
- **After each decision with a WhatsApp result** (sent or queued; not `no_reply_needed` or `superseded`): upsert the contact by `whatsapp_number` (`/crm/v3/objects/contacts/batch/upsert`) with `phone` (+E.164), and if there's a bucket, `lead_bucket` and `hs_lead_status`: hot → `OPEN_DEAL`, warm → `IN_PROGRESS`, lukewarm → `BAD_TIMING`, cold → `ATTEMPTED_TO_CONTACT`, not_interested → `UNQUALIFIED`. The latest bucket wins. `firstname`/`lastname` from the WhatsApp name only on the first sync, so edits in HubSpot are kept. The contact ID is stored on the conversation (`hubspot_contact_id`).
- **Hot leads**: one deal per conversation (`hubspot_deal_id`; a failed create is tried again on the next hot decision). Name `<WhatsApp name> – <package>`; the package is the latest profile package named by the customer, else in the latest business reply. With a package: `amount` = its profile price, `deal_currency_code` = NGN. No package: no amount. Pipeline `default`, stage `qualifiedtobuy` (Qualified to buy), associated to the contact (type 3). Never moved or closed afterwards.
- **Notes** (associated to the contact, type 202): `Auto-reply sent on WhatsApp · lead: <bucket>` after an auto-reply, `Owner reply sent on WhatsApp · lead: <bucket>` after the owner's Send, own reply, Send anyway, Yes free / No booked. No message text, no transcripts. Owner sends don't re-send the contact unless it was never synced.
- **Never blocks WhatsApp**: called after the reply is sent or the item queued, not awaited; one chain per conversation so calls stay in order. Each call: 10 s timeout; one retry after 3 s for 429, 5xx, timeout or network errors; none for 4xx. If the contact fails, the deal and note are skipped. Log: `hubspot_sync conv=N step=contact|deal|note result=ok|failed [code=<status|timeout|network>] [attempt=2]`. No text, names or numbers.
- **TODO: persisted outbox.** Syncs are held in memory: anything still pending or failed when the server restarts is lost (the next decision for that customer re-syncs the contact, bucket and deal, but a lost note is gone). Plan: an `hubspot_outbox` table (conv, step, payload without text, attempts, next_at), written in the same transaction as the decision, drained by a worker with backoff, so pending syncs survive restarts and failed ones are retried later.

## Eval

`npm run eval [-- <prompt.md> [<profile.md>]]` runs every `samples/*.txt`, compares the bucket with the sample's `EXPECTED: <bucket>` first line, and prints a table (file, expected, got, ✅/❌, guard flags), the score (e.g. "9/10"), then each sample's reason, flags and draft. It waits 2 seconds between model calls and uses a fixed today (2026-11-28, or `--today=`).
Also shown: **status** (`ready` or `handoff:<code>`), drafts ready out of total, and **register**, a two-way language check for review (not scored): `pidgin: ok` / `pidgin: MISSING` for leads who wrote in Pidgin, `english: ok` / `english: PIDGIN LEAK` for leads who didn't. Eval stops early on handoffs that would repeat for every sample (missing key, bad config, daily limit, bad key, wrong model).
**tone**: `ok`, or the guard's tone checks the final draft fails (`greeting`, `emoji`, `repeat`), plus `emoji` for more than one. Not scored.
**question / simple / conf / auto** (Stage 4c): the AI's `question_type`, `simple` and `confidence`; `auto` is `yes` when `AUTO_REPLY=simple` would answer it by itself (the 24-hour window aside), otherwise the same `auto_skip` code the live server logs (computed with the same `decide()`). A count of `yes` is printed under the score. Not scored. `samples/warm-simple-price.txt` is a fresh one-line price question, the case that should be `auto=yes`.

If `.env` or `GEMINI_API_KEY` is missing, hand off with: "Copy .env.example to .env and add your Gemini key."

## Not in v1

HubSpot, Telegram, batch runs. Owner nudges over WhatsApp are Stage 4 (above); a Telegram backup is a TODO.
