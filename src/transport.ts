// WhatsApp transport: the only code that knows Meta's payload format, kept apart from the business logic.
// MetaCloudAdapter is the real one (Cloud API format); FakeAdapter records sends for tests.
// SEND_MODE=dry-run (the default) never contacts Meta: sendText only logs "would send" with the length and a hash.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { logLine, type Logger } from "./llm.js";

export interface IncomingMessage {
  /** WhatsApp message ID ("wamid..."), used to drop duplicates. */
  id: string;
  /** The customer's WhatsApp number (wa_id) as Meta sends it. Needed to reply; never logged. */
  from: string;
  /** WhatsApp profile name, if Meta sent one. */
  name?: string;
  at: Date;
  /** Only text is handled for now; images, voice notes, stickers... are "non_text" (handed to the owner). */
  kind: "text" | "non_text";
  text?: string;
  /** Meta's message type ("text", "image", "audio", "interactive"...). Safe to log. */
  type: string;
  /** A tap on one of our reply buttons (only the owner gets buttons). kind is "non_text". */
  button?: { id: string; title: string };
  /** A swipe-reply (or a button tap): the WhatsApp ID of our message it answers. */
  contextId?: string;
  /** A photo, voice note, video, document or sticker: Meta's media ID, to download it (only for forwarding to the owner). */
  mediaId?: string;
}

/** Message types that carry a downloadable file. */
export const MEDIA_TYPES = ["image", "audio", "video", "document", "sticker"];

/** A WhatsApp reply button. id comes back when it's tapped (max 256 chars); title is shown (max 20 chars). */
export interface Button {
  id: string;
  title: string;
}

/** WhatsApp limits for interactive "button" messages. */
export const MAX_BUTTONS = 3;
export const MAX_BUTTON_TITLE = 20;
export const MAX_BODY = 1024;

export interface Transport {
  /** Checks X-Hub-Signature-256 against the raw request body. */
  verifySignature(rawBody: Buffer, header: string | undefined): boolean;
  /** Customer messages in a webhook body. Status updates (sent, delivered, read) are ignored. */
  parseIncoming(body: unknown): IncomingMessage[];
  /** Returns the sent message's WhatsApp ID (dry-run: a made-up one), so a later swipe-reply can be matched to it. */
  sendText(to: string, text: string): Promise<string | undefined>;
  /** A message with up to 3 reply buttons (Cloud API interactive "button"). Returns its WhatsApp ID. */
  sendButtons(to: string, body: string, buttons: Button[]): Promise<string | undefined>;
  /** Re-sends a customer's photo, voice note, video, document or sticker (by its incoming media ID) to another chat. */
  forwardMedia(to: string, mediaId: string, type: string): Promise<string | undefined>;
}

function checkButtons(body: string, buttons: Button[]): void {
  if (!buttons.length || buttons.length > MAX_BUTTONS) throw new Error(`A button message needs 1 to ${MAX_BUTTONS} buttons.`);
  if (body.length > MAX_BODY) throw new Error(`A button message body is limited to ${MAX_BODY} characters.`);
  for (const b of buttons) {
    if (!b.title || b.title.length > MAX_BUTTON_TITLE || !b.id || b.id.length > 256) throw new Error("Button title must be 1-20 characters, id 1-256.");
  }
}

export type SendMode = "dry-run" | "live";

/** "sha256=<hex>", as Meta signs webhook bodies with the app secret. */
export function signBody(rawBody: Buffer | string, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}

export function verifyMetaSignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header || !appSecret) return false;
  const expected = Buffer.from(signBody(rawBody, appSecret));
  const given = Buffer.from(header.trim());
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A short keyed hash of a number, so logs can tell customers apart without showing who they are. */
export const hashId = (value: string, key: string) => createHmac("sha256", key).update(value).digest("hex").slice(0, 12);

/** Untrusted JSON: every field is checked before use. */
const list = (value: any): any[] => (Array.isArray(value) ? value : []);

/** Reads customer messages from a Cloud API webhook body ({ object: "whatsapp_business_account", entry: [...] }). */
export function parseMetaPayload(body: unknown): IncomingMessage[] {
  const root = body as any;
  if (root?.object !== "whatsapp_business_account") return [];
  const out: IncomingMessage[] = [];
  for (const entry of list(root.entry)) {
    for (const change of list(entry?.changes)) {
      if (change?.field !== "messages") continue;
      const value = change.value ?? {};
      const names = new Map<string, string>();
      for (const c of list(value.contacts)) {
        if (typeof c?.wa_id === "string" && typeof c?.profile?.name === "string") names.set(c.wa_id, c.profile.name);
      }
      for (const m of list(value.messages)) {
        if (typeof m?.id !== "string" || typeof m?.from !== "string") continue;
        const seconds = Number(m.timestamp);
        const text = m.type === "text" && typeof m.text?.body === "string" && m.text.body.trim() ? m.text.body : undefined;
        const reply = m.type === "interactive" && m.interactive?.type === "button_reply" ? m.interactive.button_reply : undefined;
        const button =
          typeof reply?.id === "string" && reply.id.length <= 256 ? { id: reply.id, title: typeof reply.title === "string" ? reply.title : "" } : undefined;
        const mediaId = MEDIA_TYPES.includes(m.type) ? m[m.type]?.id : undefined;
        out.push({
          id: m.id,
          from: m.from,
          name: names.get(m.from)?.trim() || undefined,
          at: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : new Date(),
          kind: text ? "text" : "non_text",
          text,
          type: typeof m.type === "string" && /^[a-z_]{1,20}$/.test(m.type) ? m.type : "unknown",
          ...(button ? { button } : {}),
          ...(typeof m.context?.id === "string" && m.context.id.length <= 256 ? { contextId: m.context.id } : {}),
          ...(typeof mediaId === "string" && /^[\w.-]{1,128}$/.test(mediaId) ? { mediaId } : {}),
        });
      }
      // value.statuses (sent/delivered/read receipts) are ignored for now.
    }
  }
  return out;
}

export interface FakeMessage {
  from: string;
  name?: string;
  text?: string;
  /** "text" (default) or e.g. "image" for a non-text message. Ignored when button is set. */
  type?: string;
  /** A reply-button tap (type "interactive"). */
  button?: Button;
  /** A swipe-reply to this message ID. */
  contextId?: string;
  /** Media ID for a photo, voice note... (default "fake-media-id"). */
  mediaId?: string;
  id?: string;
  at?: Date;
}

/** A webhook body in Meta's format, for the simulator and tests. */
export function metaPayload(messages: FakeMessage[], phoneNumberId = "000000000000000") {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "0",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId },
              contacts: messages.map((m) => ({ profile: { name: m.name ?? "" }, wa_id: m.from })),
              messages: messages.map((m) => {
                const type = m.button ? "interactive" : (m.type ?? "text");
                const content =
                  type === "interactive"
                    ? { interactive: { type: "button_reply", button_reply: { id: m.button?.id ?? "", title: m.button?.title ?? "" } } }
                    : type === "text"
                      ? { text: { body: m.text ?? "" } }
                      : { [type]: { id: m.mediaId ?? "fake-media-id" } };
                return {
                  from: m.from,
                  id: m.id ?? `wamid.FAKE${randomUUID().replace(/-/g, "")}`,
                  timestamp: String(Math.floor((m.at ?? new Date()).getTime() / 1000)),
                  type,
                  ...content,
                  ...(m.contextId ? { context: { from: "15550000000", id: m.contextId } } : {}),
                };
              }),
            },
          },
        ],
      },
    ],
  };
}

export interface MetaConfig {
  appSecret: string;
  sendMode: SendMode;
  accessToken?: string;
  phoneNumberId?: string;
}

/** Graph API version for sending. Check it against Meta's docs when live sending is switched on. */
export const GRAPH_VERSION = "v23.0";
const SEND_TIMEOUT_MS = 15_000;
/** Downloading and re-uploading a photo or voice note can take longer than a text send. */
const MEDIA_TIMEOUT_MS = 30_000;

export class MetaCloudAdapter implements Transport {
  constructor(
    private readonly config: MetaConfig,
    private readonly log: Logger,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  verifySignature(rawBody: Buffer, header: string | undefined): boolean {
    return verifyMetaSignature(rawBody, header, this.config.appSecret);
  }

  parseIncoming(body: unknown): IncomingMessage[] {
    return parseMetaPayload(body);
  }

  async sendText(to: string, text: string): Promise<string | undefined> {
    return this.send(to, text.length, { type: "text", text: { preview_url: false, body: text } });
  }

  async sendButtons(to: string, body: string, buttons: Button[]): Promise<string | undefined> {
    checkButtons(body, buttons);
    return this.send(to, body.length, {
      type: "interactive",
      interactive: { type: "button", body: { text: body }, action: { buttons: buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) } },
    }, buttons.length);
  }

  /**
   * Downloads the customer's file (GET /<media-id> for its URL, then the URL, both with the access token), uploads it
   * again (POST /<phone-number-id>/media) and sends it. Incoming media IDs can't be sent directly. Throws on failure.
   */
  async forwardMedia(to: string, mediaId: string, type: string): Promise<string | undefined> {
    const fields = { mode: this.config.sendMode, kind: "media", type, to: hashId(to, this.config.appSecret) };
    if (this.config.sendMode !== "live") {
      logLine(this.log, "wa_send", { ...fields, result: "would_send" });
      return `wamid.DRYRUN${randomUUID().replace(/-/g, "")}`;
    }
    const { accessToken, phoneNumberId } = this.config;
    if (!accessToken || !phoneNumberId) throw new Error("Live sending needs WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID.");
    const auth = { Authorization: `Bearer ${accessToken}` };
    const step = async (name: string, res: Response) => {
      if (!res.ok) {
        logLine(this.log, "wa_send", { ...fields, result: "fail", step: name, status: res.status });
        throw new Error(`WhatsApp media ${name} failed: HTTP ${res.status}`);
      }
      return res;
    };
    const info = (await (await step("lookup", await this.fetchFn(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, { headers: auth, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) }))).json()) as {
      url?: string;
      mime_type?: string;
    };
    if (!info.url) throw new Error("WhatsApp media lookup gave no URL");
    const file = await (await step("download", await this.fetchFn(info.url, { headers: auth, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) }))).arrayBuffer();
    const mime = info.mime_type ?? "application/octet-stream";
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", mime);
    form.append("file", new Blob([file], { type: mime }), `file.${mime.split("/")[1]?.split(";")[0] ?? "bin"}`);
    const uploaded = (await (
      await step("upload", await this.fetchFn(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/media`, { method: "POST", headers: auth, body: form, signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) }))
    ).json()) as { id?: string };
    if (!uploaded.id) throw new Error("WhatsApp media upload gave no ID");
    return this.send(to, file.byteLength, { type, [type]: { id: uploaded.id } }, undefined, "media");
  }

  private async send(to: string, length: number, message: Record<string, unknown>, buttons?: number, kind?: string): Promise<string | undefined> {
    const fields = { mode: this.config.sendMode, kind: kind ?? (buttons ? "buttons" : "text"), to: hashId(to, this.config.appSecret), length, buttons };
    if (this.config.sendMode !== "live") {
      logLine(this.log, "wa_send", { ...fields, result: "would_send" });
      return `wamid.DRYRUN${randomUUID().replace(/-/g, "")}`;
    }
    const { accessToken, phoneNumberId } = this.config;
    if (!accessToken || !phoneNumberId) throw new Error("Live sending needs WA_ACCESS_TOKEN and WA_PHONE_NUMBER_ID.");
    const res = await this.fetchFn(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, ...message }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      logLine(this.log, "wa_send", { ...fields, result: "fail", status: res.status });
      throw new Error(`WhatsApp send failed: HTTP ${res.status}`);
    }
    logLine(this.log, "wa_send", { ...fields, result: "ok" });
    // Meta answers { messages: [{ id: "wamid..." }] }.
    const reply = (await res.json().catch(() => undefined)) as { messages?: { id?: unknown }[] } | undefined;
    const id = reply?.messages?.[0]?.id;
    return typeof id === "string" ? id : undefined;
  }
}

/** For tests: parses and verifies like Meta, records sends instead of sending. */
export class FakeAdapter implements Transport {
  /** text is the body for a button message; buttons is set only for those. id is the made-up WhatsApp ID. */
  readonly sent: { to: string; text: string; buttons?: Button[]; id: string }[] = [];
  /** Set to make the next sends fail. */
  failSends = false;
  /** Forwarded media, in order. */
  readonly forwarded: { to: string; mediaId: string; type: string; id: string }[] = [];
  /** Set to make media forwarding fail (sends still work). */
  failMedia = false;

  constructor(readonly appSecret = "test-app-secret") {}

  verifySignature(rawBody: Buffer, header: string | undefined): boolean {
    return verifyMetaSignature(rawBody, header, this.appSecret);
  }

  parseIncoming(body: unknown): IncomingMessage[] {
    return parseMetaPayload(body);
  }

  async sendText(to: string, text: string): Promise<string | undefined> {
    if (this.failSends) throw new Error("fake send failed");
    const id = `wamid.OUT${this.sent.length + 1}`;
    this.sent.push({ to, text, id });
    return id;
  }

  async sendButtons(to: string, body: string, buttons: Button[]): Promise<string | undefined> {
    checkButtons(body, buttons);
    if (this.failSends) throw new Error("fake send failed");
    const id = `wamid.OUT${this.sent.length + 1}`;
    this.sent.push({ to, text: body, buttons, id });
    return id;
  }

  async forwardMedia(to: string, mediaId: string, type: string): Promise<string | undefined> {
    if (this.failMedia || this.failSends) throw new Error("fake media forward failed");
    const id = `wamid.MEDIA${this.forwarded.length + 1}`;
    this.forwarded.push({ to, mediaId, type, id });
    return id;
  }
}
