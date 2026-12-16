import type { JsonValue } from "mailspring-exports";
import { z } from "zod";

import { lookup } from "./registry";
import type { ConfigStore } from "./registry";
import { trackerOrigin } from "./settings";
import type { Settings } from "./settings";
import type { Transport } from "./transport";

export const READ_REFRESH_MS = 60_000;
/**
 * A token's answer never changes once the token exists (migration 0005), so a found
 * token is kept for the plugin's lifetime.
 */
const FOREVER = Number.POSITIVE_INFINITY;
/**
 * A message whose Message-ID the Worker does not know is untracked, and stays so: a
 * not-found answer is kept this long, once the message is REGISTRATION_GRACE_MS old.
 */
export const UNTRACKED_CACHE_MS = 6 * 60 * 60_000;
/**
 * An outside sender reports the Message-ID when it marks the email sent, which can come
 * after Mailspring already shows the Sent copy; until a message is this old, a
 * not-found answer is kept only READ_REFRESH_MS, like any other.
 */
export const REGISTRATION_GRACE_MS = 60 * 60_000;
const event = z.object({
  at: z.number(),
  class: z.string(),
  counted: z.number(),
  country: z.string(),
  duplicate: z.number(),
  hint: z.string().nullable(),
  kind: z.enum(["open", "click"]),
  label: z.string(),
  link_token: z.string().nullable(),
  preloadHint: z.string().nullable(),
  recipient_token: z.string().nullable(),
  user_agent: z.string(),
  via: z.string().nullable(),
});
export const readDetail = z.object({
  events: z.array(event),
  links: z.array(
    z.object({ name: z.string(), token: z.string(), url: z.string() })
  ),
  message: z.object({ shared: z.number(), token: z.string() }),
  recipients: z.array(
    z.object({
      address: z.string(),
      clicks: z.number(),
      current: z.boolean(),
      opens: z.number(),
      token: z.string(),
    })
  ),
});
export type ReadDetail = z.infer<typeof readDetail>;

export interface ReadMessage {
  id?: string;
  headerMessageId: string;
  draft: boolean;
  body?: string;
  categories?: () => { role: string }[];
  isFromMe?: () => boolean;
  /** When the message was sent, as Mailspring has it. */
  date?: Date;
}

/** Only our origin and top-level markup: never resolve a quoted correspondent's tracker. */
export const bodyToken = (body: string, origin: string): string | null => {
  const root = new DOMParser().parseFromString(body, "text/html");
  for (const node of root.querySelectorAll("img[src], a[href]")) {
    if (node.closest("blockquote, .gmail_quote")) {
      continue;
    }
    const raw =
      node.getAttribute(node.tagName === "IMG" ? "src" : "href") ?? "";
    if (!URL.canParse(raw)) {
      continue;
    }
    const url = new URL(raw);
    if (url.origin !== origin) {
      continue;
    }
    const match =
      /^\/(?:i\/(?<image>[\w-]{22})\.png|l\/(?<link>[\w-]{22}))$/u.exec(
        url.pathname
      );
    if (match) {
      return match.groups?.image ?? match.groups?.link ?? null;
    }
  }
  return null;
};

// Mailspring keeps headerMessageId without the angle brackets the tracker stores (live, 2026-11-17).
const bracketed = (id: string): string => (id.startsWith("<") ? id : `<${id}>`);

interface Answer {
  /** The HTTP status; null when there was no usable answer (offline, malformed). */
  status: number | null;
  value: JsonValue | null;
}

/** How long to keep an answer. */
type Keep = (answer: Answer) => number;
const REFRESH: Keep = () => READ_REFRESH_MS;

const tokenTarget = z.object({ message: z.string() });

/**
 * Each endpoint caches successes and failures, coalescing concurrent requests: for
 * READ_REFRESH_MS, or as long as `keep` says for answers that cannot change.
 */
export const createReadClient = (options: {
  settings: () => Settings;
  config: ConfigStore;
  transport: Transport;
  now: () => number;
  loadBody: (message: ReadMessage) => Promise<string>;
}) => {
  const cache = new Map<
    string,
    { at: number; keepMs: number; result: Promise<Answer> }
  >();
  const fetchAnswer = async (url: string, token: string): Promise<Answer> => {
    let status: number | null = null;
    try {
      const response = await options.transport({ method: "GET", token, url });
      ({ status } = response);
      return {
        status,
        value:
          status === 200 ? z.json().parse(JSON.parse(response.body)) : null,
      };
    } catch {
      // Malformed answers are failures too, kept no longer than READ_REFRESH_MS.
      return { status: status === 200 ? null : status, value: null };
    }
  };
  const get = async (
    path: string,
    keep: Keep = REFRESH
  ): Promise<JsonValue | null> => {
    const settings = options.settings();
    const origin = trackerOrigin(settings);
    const token = settings.readToken ?? "";
    if (origin === null || token === "") {
      return null;
    }
    const key = `${origin}:${token}:${path}`;
    const existing = cache.get(key);
    if (existing && options.now() - existing.at < existing.keepMs) {
      const answer = await existing.result;
      return answer.value;
    }
    const entry = {
      at: options.now(),
      keepMs: READ_REFRESH_MS,
      result: fetchAnswer(`${origin}/api/${path}`, token),
    };
    cache.set(key, entry);
    const answer = await entry.result;
    entry.keepMs = keep(answer);
    return answer.value;
  };
  /** A not-found Message-ID is kept long once the message is past its grace time. */
  const keepMessageId =
    (message: ReadMessage): Keep =>
    ({ status }) =>
      status === 404 &&
      message.date !== undefined &&
      options.now() - message.date.getTime() >= REGISTRATION_GRACE_MS
        ? UNTRACKED_CACHE_MS
        : READ_REFRESH_MS;
  const resolveBody = async (message: ReadMessage): Promise<string | null> => {
    if (
      // On Gmail "Sent" is a label and messages live in All Mail, so a folder check alone misses them.
      !(
        message.isFromMe?.() === true ||
        message.categories?.().some((category) => category.role === "sent") ===
          true
      )
    ) {
      return null;
    }
    const origin = trackerOrigin(options.settings());
    if (origin === null || (options.settings().readToken ?? "") === "") {
      return null;
    }
    const carried = bodyToken(
      message.body ?? (await options.loadBody(message)),
      origin
    );
    if (carried === null) {
      const found = z
        .object({ token: z.string() })
        .safeParse(
          await get(
            `messages/by-message-id/${encodeURIComponent(bracketed(message.headerMessageId))}`,
            keepMessageId(message)
          )
        );
      return found.success ? found.data.token : null;
    }
    const target = tokenTarget.safeParse(
      await get(`tokens/${carried}`, ({ value }) =>
        tokenTarget.safeParse(value).success ? FOREVER : READ_REFRESH_MS
      )
    );
    if (!target.success) {
      return null;
    }
    return target.data.message;
  };
  return {
    clear: () => {
      cache.clear();
    },
    list: async () => {
      const parsed = z
        .object({
          messages: z.array(
            z.object({
              clicks: z.number(),
              opens: z.number(),
              token: z.string(),
            })
          ),
        })
        .safeParse(await get("messages"));
      return parsed.success ? parsed.data.messages : [];
    },
    read: async (message: ReadMessage): Promise<ReadDetail | null> => {
      try {
        if (message.draft) {
          return null;
        }
        const token =
          lookup(options.config, message.headerMessageId)?.token ??
          (await resolveBody(message));
        if (token === null) {
          return null;
        }
        const detail = readDetail.safeParse(
          await get(`messages/${encodeURIComponent(token)}`)
        );
        return detail.success ? detail.data : null;
      } catch {
        return null;
      }
    },
  };
};
