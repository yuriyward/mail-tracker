import { z } from "zod";

import { BURST_WINDOW_MS } from "./classify";
import type { Db, Row, Statement } from "./env";
import { gmailProxyReason } from "./gmail-proxy";
import type { MailHost } from "./mail-host";
import { hintWindow } from "./preload";
import {
  count,
  eventRow,
  countedOpenRow,
  linkRow,
  linkWithSentAt,
  messageRow,
  recipientActivityRow,
  messageSummary,
  pixelTarget,
  recipientLinkRow,
  recipientRow,
  tokenTargetRow,
} from "./schema";
import type {
  EventRow,
  CountedOpenRow,
  LinkRow,
  LinkWithSentAt,
  MessageRow,
  MessageSummary,
  PixelTarget,
  RecipientActivityRow,
  RecipientLinkRow,
  RecipientRow,
  TokenTargetRow,
} from "./schema";

/** A repeat by the same actor on the same image or link within this window is not counted again. */
export const DEDUPE_WINDOW_MS = 30_000;

const one = async <S extends z.ZodType>(
  statement: Statement,
  schema: S
): Promise<z.infer<S> | null> => {
  const row: Row | null = await statement.first();
  return row === null ? null : schema.parse(row);
};

const many = async <S extends z.ZodType>(
  statement: Statement,
  schema: S
): Promise<z.infer<S>[]> => {
  const { results } = await statement.all();
  return results.map((row) => schema.parse(row));
};

export interface Registration {
  draftId: string;
  /** The draft itself carries tracking (ADR-0004); never cleared once set. */
  draftTracked: boolean;
  subject: string;
  recipient: string;
  /** Destinations with their own text in the email ('' when none). */
  links: { url: string; text: string }[];
  /** Addresses that get their own token set (see tokenSetAddresses). */
  recipients: string[];
  mailHosts?: ReadonlyMap<string, MailHost>;
  shared: boolean;
  at: number;
  newToken: () => string;
}

export interface RecipientSet {
  recipient: RecipientRow;
  /** Redirect tokens of this set, one per link of the message. */
  links: RecipientLinkRow[];
}

export interface Registered {
  message: MessageRow;
  created: boolean;
  links: LinkRow[];
  /** The sets of the latest registration, in registration order. */
  recipients: RecipientSet[];
}

const OF_DRAFT = "(SELECT token FROM messages WHERE draft_id = ?)";

/** Marks the draft's sets current exactly when they are in this registration. */
const recipientStatements = (db: Db, r: Registration): Statement[] => [
  db
    .prepare(
      `UPDATE recipients SET current = 0 WHERE message_token = ${OF_DRAFT}`
    )
    .bind(r.draftId),
  ...r.recipients.map((address) =>
    db
      .prepare(
        `INSERT INTO recipients (token, message_token, address, position, current, mail_host)
         SELECT ?, m.token, ?,
           (SELECT COALESCE(MAX(position) + 1, 0) FROM recipients WHERE message_token = m.token), 1, ?
         FROM messages m WHERE m.draft_id = ?
         ON CONFLICT (message_token, address) DO UPDATE SET current = 1, mail_host = excluded.mail_host`
      )
      .bind(
        r.newToken(),
        address,
        r.mailHosts?.get(address) ?? "unknown",
        r.draftId
      )
  ),
];

const recipientSets = async (
  db: Db,
  messageToken: string
): Promise<{ recipients: RecipientRow[]; links: RecipientLinkRow[] }> => {
  const [recipients, links] = await Promise.all([
    many(
      db
        .prepare(
          "SELECT * FROM recipients WHERE message_token = ? ORDER BY position"
        )
        .bind(messageToken),
      recipientRow
    ),
    many(
      db
        .prepare(
          `SELECT rl.* FROM recipient_links rl JOIN recipients r ON r.token = rl.recipient_token
           WHERE r.message_token = ?`
        )
        .bind(messageToken),
      recipientLinkRow
    ),
  ]);
  return { links, recipients };
};

/** Adds a redirect token for every (current set, link) pair that has none yet. */
const fillRecipientLinks = async (
  db: Db,
  messageToken: string,
  links: LinkRow[],
  newToken: () => string
): Promise<RecipientSet[]> => {
  const before = await recipientSets(db, messageToken);
  const current = before.recipients.filter((row) => row.current === 1);
  const have = new Set(
    before.links.map((rl) => `${rl.recipient_token} ${rl.link_token}`)
  );
  const missing = current.flatMap((recipient) =>
    links
      .filter((link) => !have.has(`${recipient.token} ${link.token}`))
      .map((link) =>
        db
          .prepare(
            `INSERT INTO recipient_links (token, recipient_token, link_token) VALUES (?, ?, ?)
             ON CONFLICT (recipient_token, link_token) DO NOTHING`
          )
          .bind(newToken(), recipient.token, link.token)
      )
  );
  let after = before;
  if (missing.length > 0) {
    await db.batch(missing);
    after = await recipientSets(db, messageToken);
  }
  return current.map((recipient) => ({
    links: after.links.filter((rl) => rl.recipient_token === recipient.token),
    recipient,
  }));
};

const messageLinks = async (db: Db, messageToken: string): Promise<LinkRow[]> =>
  await many(
    db
      .prepare("SELECT * FROM links WHERE message_token = ? ORDER BY position")
      .bind(messageToken),
    linkRow
  );

/**
 * A token's destination, set and message are fixed when it is minted and never change
 * (migration 0005 refuses such an UPDATE): the split-send gate checks a redirect against
 * its destination before it lets a copy out, so a token pointed elsewhere afterwards would
 * defeat it. Throws if a registration changed one anyway.
 */
export const assertTokensKept = (
  before: readonly LinkRow[],
  after: readonly LinkRow[]
): void => {
  const now = new Map(after.map((link) => [link.token, link]));
  for (const link of before) {
    const kept = now.get(link.token);
    if (
      kept?.url !== link.url ||
      kept.position !== link.position ||
      kept.message_token !== link.message_token
    ) {
      throw new Error(`link token ${link.token} changed after it was minted`);
    }
  }
};

/**
 * Creates the message for a draft, or updates its subject and recipient, and adds a token for
 * every URL not yet registered. Idempotent per draft and URL, so repeated registration while
 * the email is composed (from any window) converges on one message row.
 */
export const registerMessage = async (
  db: Db,
  r: Registration
): Promise<Registered> => {
  const existing = await one(
    db.prepare("SELECT * FROM messages WHERE draft_id = ?").bind(r.draftId),
    messageRow
  );
  const before = existing ? await messageLinks(db, existing.token) : [];
  await db.batch([
    db
      .prepare(
        `INSERT INTO messages (token, draft_id, subject, recipient, shared, draft_tracked, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (draft_id) DO UPDATE SET subject = excluded.subject,
           recipient = excluded.recipient, shared = excluded.shared,
           draft_tracked = MAX(draft_tracked, excluded.draft_tracked)`
      )
      .bind(
        r.newToken(),
        r.draftId,
        r.subject,
        r.recipient,
        r.shared ? 1 : 0,
        r.draftTracked ? 1 : 0,
        r.at
      ),
    // A link's text follows the latest registration that has some for it.
    ...r.links.map(({ url, text }) =>
      db
        .prepare(
          `INSERT INTO links (token, message_token, position, url, text)
           SELECT ?, m.token,
             (SELECT COALESCE(MAX(position) + 1, 0) FROM links WHERE message_token = m.token), ?, ?
           FROM messages m WHERE m.draft_id = ?
           ON CONFLICT (message_token, url) DO UPDATE
             SET text = CASE WHEN excluded.text = '' THEN links.text ELSE excluded.text END`
        )
        .bind(r.newToken(), url, text, r.draftId)
    ),
    ...recipientStatements(db, r),
  ]);
  const message = await one(
    db.prepare("SELECT * FROM messages WHERE draft_id = ?").bind(r.draftId),
    messageRow
  );
  if (!message) {
    throw new Error("registered message not found");
  }
  const links = await messageLinks(db, message.token);
  assertTokensKept(before, links);
  const recipients = await fillRecipientLinks(
    db,
    message.token,
    links,
    r.newToken
  );
  return { created: existing === null, links, message, recipients };
};

/** Records the send time once; later calls (one per recipient, retries) keep the first. */
/** Accepted clock skew between the plugin's reported send time and the Worker's clock. */
const SKEW_MS = 5 * 60 * 1000;

/**
 * Records the delivery time once; later calls (retries) keep the first. The plugin reports
 * when Mailspring confirmed delivery, so a retry hours later still stores the real time;
 * a reported time before registration or in the future is replaced by the Worker's clock.
 */
export const markSent = async (
  db: Db,
  token: string,
  sent: { reported: number | null; now: number; messageId?: string | undefined }
): Promise<boolean | "conflict"> => {
  const row = await one(
    db
      .prepare(
        `UPDATE messages SET sent_at = COALESCE(sent_at,
           CASE WHEN ?1 IS NOT NULL AND ?1 >= created_at AND ?1 <= ?2 + ?3 THEN ?1 ELSE ?2 END),
           message_id = COALESCE(message_id, ?5)
         WHERE token = ?4 AND (?5 IS NULL OR message_id IS NULL OR message_id = ?5) RETURNING token`
      )
      .bind(sent.reported, sent.now, SKEW_MS, token, sent.messageId ?? null),
    messageRow.pick({ token: true })
  );
  if (row) {
    return true;
  }
  const existing = await one(
    db.prepare("SELECT token FROM messages WHERE token = ?").bind(token),
    messageRow.pick({ token: true })
  );
  return existing ? "conflict" : false;
};

const findMessage = async (db: Db, token: string): Promise<MessageRow | null> =>
  await one(
    db.prepare("SELECT * FROM messages WHERE token = ?").bind(token),
    messageRow
  );

/** A redirect token: a recipient's (ADR-0003) or, from before 0002, the message's own. */
export const findLink = async (
  db: Db,
  token: string
): Promise<LinkWithSentAt | null> =>
  await one(
    db
      .prepare(
        `SELECT l.*, rl.recipient_token, COALESCE(m.sent_at, m.created_at) AS sent_at
         FROM recipient_links rl JOIN links l ON l.token = rl.link_token
         JOIN messages m ON m.token = l.message_token WHERE rl.token = ?1
         UNION ALL
         SELECT l.*, NULL, COALESCE(m.sent_at, m.created_at) FROM links l
         JOIN messages m ON m.token = l.message_token WHERE l.token = ?1`
      )
      .bind(token),
    linkWithSentAt
  );

/** An image token: a recipient's (ADR-0003) or, from before 0002, the message's own. */
export const findPixel = async (
  db: Db,
  token: string
): Promise<PixelTarget | null> =>
  await one(
    db
      .prepare(
        `SELECT r.message_token, r.token AS recipient_token,
           COALESCE(m.sent_at, m.created_at) AS sent_at
         FROM recipients r JOIN messages m ON m.token = r.message_token WHERE r.token = ?1
         UNION ALL
         SELECT m.token, NULL, COALESCE(m.sent_at, m.created_at) FROM messages m
         WHERE m.token = ?1`
      )
      .bind(token),
    pixelTarget
  );

export interface Actor {
  messageToken: string;
  ip: string;
  userAgent: string;
}

/** Other links of the message the same actor clicked just before, leaving out self events. */
export const countOtherLinksInBurst = async (
  db: Db,
  actor: Actor & { linkToken: string; at: number }
): Promise<number> => {
  const row = await one(
    db
      .prepare(
        `SELECT COUNT(DISTINCT link_token) AS n FROM events
         WHERE message_token = ? AND ip = ? AND user_agent = ? AND kind = 'click'
           AND class != 'self' AND link_token != ? AND at BETWEEN ? AND ?`
      )
      .bind(
        actor.messageToken,
        actor.ip,
        actor.userAgent,
        actor.linkToken,
        actor.at - BURST_WINDOW_MS,
        actor.at
      ),
    count
  );
  return row?.n ?? 0;
};

/**
 * Inserts the event. Every hit is kept (ADR-0001); a repeat by the same actor (IP, user
 * agent and HTTP method) on the same image or link of the same recipient within
 * DEDUPE_WINDOW_MS is flagged `duplicate` so summaries skip it. A HEAD followed by a GET
 * is not a repeat.
 */
export const insertEvent = async (
  db: Db,
  event: Omit<EventRow, "id" | "duplicate" | "preview" | "gmail_self">
): Promise<void> => {
  await db
    .prepare(
      `INSERT INTO events (message_token, link_token, kind, at, method, ip, user_agent,
         as_organization, country, class, reason, counted, recipient_token, duplicate)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?14, EXISTS (
         SELECT 1 FROM events WHERE message_token = ?1 AND link_token IS ?2 AND ip = ?6
           AND user_agent = ?7 AND method = ?5 AND recipient_token IS ?14
           AND at BETWEEN ?4 - ?13 AND ?4
       )`
    )
    .bind(
      event.message_token,
      event.link_token,
      event.kind,
      event.at,
      event.method,
      event.ip,
      event.user_agent,
      event.as_organization,
      event.country,
      event.class,
      event.reason,
      event.counted,
      DEDUPE_WINDOW_MS,
      event.recipient_token
    )
    .run();
};

/*
 * Reading the rules below costs D1 rows: Cloudflare bills every row a query steps over,
 * including each per-event lookup and each row put through a sort. So the reads walk
 * each event once, from its token set (`r`) and message (`m`) already in hand, through
 * the partial indexes of migration 0008 where only counted or message-level events
 * matter, and leave sorting to the Worker where SQLite would need a temporary b-tree.
 * Events always belong to their token set's message (findPixel, findLink).
 */

/**
 * A draft preview: a hit on a draft that carries tracking, before it was sent or while it
 * is unsent (ADR-0004). Needs `e` (event) and `m` (its message) in scope.
 */
const PREVIEW =
  "(m.draft_tracked = 1 AND (m.sent_at IS NULL OR e.at < m.sent_at))";

/** How a query knows whether the event's token set is of a non-Google mail host. */
const SET_HOST = {
  /** `r` is the event's own token set (r.token = e.recipient_token), already read. */
  joined: "r.mail_host = 'other'",
  /** A message-level event has no token set. */
  none: "0",
} as const;

/**
 * Gmail on-open fetches for non-Google token sets (ADR-0005), applied only on read;
 * `otherHost` is true when the event's token set is of a non-Google host (SET_HOST).
 */
const gmailSelf = (
  otherHost: string
): string => `(e.kind = 'open' AND e.class = 'proxy'
  AND e.reason LIKE 'on-open image proxy%'
  AND (e.reason LIKE '%ggpht.com%' OR e.reason LIKE '%GoogleImageProxy%')
  AND m.sent_at IS NOT NULL AND e.at >= m.sent_at
  AND ${otherHost})`;
/** Gmail delivery fetches within 30 seconds of the delivery notice (ADR-0006). */
const GMAIL_PREFETCH = `(e.kind = 'open' AND e.class = 'proxy'
  AND e.reason LIKE 'on-open image proxy%'
  AND ${gmailProxyReason.sql("e.reason")}
  AND m.sent_at IS NOT NULL
  AND e.at BETWEEN m.sent_at - 30000 AND m.sent_at + 30000)`;
/** Counted, not a repeat, and none of the read-time rules applies. */
const counted = (otherHost: string): string =>
  `e.counted = 1 AND e.duplicate = 0 AND NOT ${PREVIEW} AND NOT ${gmailSelf(otherHost)} AND NOT ${GMAIL_PREFETCH}`;
/** The emails the list shows: sent, or with events (e.g. the sent notice was lost). */
const LISTED =
  "(m.sent_at IS NOT NULL OR EXISTS (SELECT 1 FROM events x WHERE x.message_token = m.token))";

/** A counted open of a probable human or an on-open image proxy. */
const countedOpenIf = (countedIf: string): string =>
  `e.kind = 'open' AND e.class IN ('human', 'proxy') AND ${countedIf}`;

/**
 * One pass over the events `e` in scope, as a JSON array: first and last counted open,
 * last counted click, counted opens, counted clicks, every event (`events`, an SQL
 * expression: COUNT(*), or NULL when only counted events are walked), and the counted
 * opens of probable humans and on-open proxies (id, at, class, reason).
 */
const figures = (countedIf: string, events = "COUNT(*)"): string => `json_array(
  MIN(CASE WHEN e.kind = 'open' AND ${countedIf} THEN e.at END),
  MAX(CASE WHEN e.kind = 'open' AND ${countedIf} THEN e.at END),
  MAX(CASE WHEN e.kind = 'click' AND ${countedIf} THEN e.at END),
  COUNT(CASE WHEN e.kind = 'open' AND ${countedIf} THEN 1 END),
  COUNT(CASE WHEN e.kind = 'click' AND ${countedIf} THEN 1 END),
  ${events},
  json_group_array(json_array(e.id, e.at, e.class, e.reason))
    FILTER (WHERE ${countedOpenIf(countedIf)}))`;

const at = z.number().nullable();
const figuresJson = z
  .string()
  .transform((text) => z.json().parse(JSON.parse(text)))
  .pipe(
    z.tuple([
      at,
      at,
      at,
      z.number(),
      z.number(),
      z.number().nullable(),
      z.array(
        z.tuple([
          z.number(),
          z.number(),
          countedOpenRow.shape.class,
          z.string(),
        ])
      ),
    ])
  )
  .transform(
    ([firstOpen, lastOpen, lastClick, opens, clicks, events, openRows]) => ({
      clicks,
      counted: openRows.map(([id, time, kind, reason]) => ({
        at: time,
        class: kind,
        id,
        reason,
      })),
      events,
      firstOpen,
      lastClick,
      lastOpen,
      opens,
    })
  );
type Figures = z.infer<typeof figuresJson>;

/** The counted opens of one token set (or an email's message-level tokens) as rows. */
const opensOf = (
  f: Figures,
  owner: {
    message_token: string;
    recipient_token: string | null;
    address: string | null;
  }
): CountedOpenRow[] => f.counted.map((open) => ({ ...open, ...owner }));

/** Oldest first; sorted here, where SQL would pay a D1 row per open to sort. */
const byTime = (opens: readonly CountedOpenRow[]): CountedOpenRow[] =>
  opens.toSorted((a, b) => a.at - b.at || a.id - b.id);

/** The scoped emails, from a bound JSON array (D1 caps bound parameters at 100). */
const SCOPED = "(SELECT value FROM json_each(?1))";

/**
 * Which counted opens to read. A preload hint (src/preload.ts) compares opens to one
 * address across emails, and a re-open (src/reopen.ts) compares opens within one token
 * set, so the opens of some emails plus every open to their current addresses give the
 * same hints and re-opens for those emails as every open would. `emails`: those emails'
 * tokens; `address`: one person's token sets; null: every open.
 */
export type OpenScope =
  | { emails: readonly string[] }
  | { address: string }
  | null;

const OPEN_COLUMNS =
  "e.id, e.at, e.message_token, e.recipient_token, e.class, e.reason";

/**
 * Current token sets of the scoped emails, and of their known addresses on any email;
 * reached through indexes on recipients.
 */
const SCOPED_SETS = `(SELECT token FROM recipients WHERE current = 1 AND message_token IN ${SCOPED}
  UNION SELECT token FROM recipients WHERE current = 1 AND address IN
    (SELECT address FROM recipients WHERE current = 1 AND address != '' AND message_token IN ${SCOPED}))`;

/**
 * Counted opens through the token sets `r` that `sets` picks: each set, its message,
 * then its counted events through events_counted.
 */
const throughSets = (sets: string): string =>
  `SELECT ${OPEN_COLUMNS}, r.address FROM recipients r
   CROSS JOIN messages m CROSS JOIN events e
   WHERE ${sets} AND m.token = r.message_token AND e.recipient_token = r.token
     AND ${countedOpenIf(counted(SET_HOST.joined))}`;

/** Message-level counted opens of the scoped emails, through events_message_level. */
const MESSAGE_LEVEL = `SELECT ${OPEN_COLUMNS}, NULL AS address FROM messages m
   CROSS JOIN events e
   WHERE m.token IN ${SCOPED} AND e.message_token = m.token
     AND e.recipient_token IS NULL AND ${countedOpenIf(counted(SET_HOST.none))}`;

/** Every counted open, the reference the scoped reads are tested against. */
const EVERY_OPEN = `SELECT ${OPEN_COLUMNS}, r.address FROM events e
   JOIN messages m ON m.token = e.message_token
   LEFT JOIN recipients r ON r.token = e.recipient_token
   WHERE ${countedOpenIf(counted("EXISTS (SELECT 1 FROM recipients host WHERE host.token = e.recipient_token AND host.mail_host = 'other')"))}
     AND (e.recipient_token IS NULL OR r.current = 1)`;

/** The SQL of a scope and its one bound value (null: nothing to bind). */
export interface OpensQuery {
  sql: string;
  value: string | null;
}

/** The query for a scope (exported for the query-plan test); rows come unordered. */
export const countedOpensQuery = (scope: OpenScope): OpensQuery => {
  if (scope === null) {
    return { sql: EVERY_OPEN, value: null };
  }
  if ("address" in scope) {
    return {
      sql: throughSets("r.address = ?1 AND r.current = 1"),
      value: scope.address,
    };
  }
  return {
    sql: `${throughSets(`r.token IN ${SCOPED_SETS}`)} UNION ALL ${MESSAGE_LEVEL}`,
    value: JSON.stringify(scope.emails),
  };
};

/**
 * Every counted, non-repeat open (probable human or on-open image proxy) through a current recipient's token set
 * or a message-level token, oldest first: the input of the re-open signal (src/reopen.ts)
 * and of the Gmail preload hint (src/preload.ts), which compares emails to one address.
 * A scope (OpenScope) reads only what its emails or person need, not every open.
 */
export const countedOpens = async (
  db: Db,
  scope: OpenScope = null
): Promise<CountedOpenRow[]> => {
  const { sql, value } = countedOpensQuery(scope);
  const statement = db.prepare(sql);
  return byTime(
    await many(
      value === null ? statement : statement.bind(value),
      countedOpenRow
    )
  );
};

/** A time window, inclusive (preload.hintWindow). */
export interface Window {
  from: number;
  to: number;
}

/**
 * Counted opens in `window` to the known current addresses of these emails, on other
 * emails: with the emails' own opens, what countedOpens({ emails }) gives as far as
 * hints in that window go.
 */
const otherEmailOpens = async (
  db: Db,
  emails: readonly string[],
  window: Window
): Promise<CountedOpenRow[]> =>
  await many(
    db
      .prepare(
        `${throughSets(
          `r.address IN (SELECT address FROM recipients WHERE current = 1 AND address != ''
             AND message_token IN ${SCOPED})
           AND r.current = 1 AND r.message_token NOT IN ${SCOPED}`
        )} AND e.at BETWEEN ?2 AND ?3`
      )
      .bind(JSON.stringify(emails), window.from, window.to),
    countedOpenRow
  );

/**
 * Counted opens in `window` to one email's known current addresses, on other emails:
 * what a preload hint on that email's opens in that window compares them with.
 */
export const neighbourOpens = async (
  db: Db,
  email: string,
  window: Window
): Promise<CountedOpenRow[]> =>
  byTime(
    await many(
      db
        .prepare(
          `${throughSets(
            `r.address IN (SELECT address FROM recipients WHERE message_token = ?1
               AND current = 1 AND address != '')
             AND r.current = 1 AND r.message_token != ?1`
          )} AND e.at BETWEEN ?2 AND ?3`
        )
        .bind(email, window.from, window.to),
      countedOpenRow
    )
  );

/** Which emails a list holds: the usual list, or every email not marked sent yet. */
export type Listed = "listed" | "unsent";

/**
 * Which events a list reads: every one, so it can count them (`events`), or only the
 * counted ones (events_counted), when the count of every event is not needed.
 */
export type Walk = "all" | "counted";

const listedRow = messageRow.extend({ own: figuresJson });
type ListedRow = z.infer<typeof listedRow>;

/**
 * Sent emails (or ones with events), or with `unsent` every email not marked sent,
 * newest first, with the figures of their message-level events (from before 0002).
 */
const listedMessages = async (
  db: Db,
  limit: number,
  listed: Listed,
  walk: Walk
): Promise<ListedRow[]> => {
  const countedIf = counted(SET_HOST.none);
  const own =
    walk === "all"
      ? `SELECT ${figures(countedIf)} FROM events e
         WHERE e.message_token = m.token AND e.recipient_token IS NULL`
      : `SELECT ${figures("1", "NULL")} FROM events e
         WHERE e.message_token = m.token AND e.recipient_token IS NULL AND ${countedIf}`;
  return await many(
    db
      .prepare(
        `SELECT m.*, (${own}) AS own FROM messages m
         WHERE ${listed === "unsent" ? "m.sent_at IS NULL" : LISTED}
         ORDER BY COALESCE(m.sent_at, m.created_at) DESC LIMIT ?`
      )
      .bind(limit),
    listedRow
  );
};

const setFiguresRow = recipientRow
  .pick({
    address: true,
    current: true,
    message_token: true,
    position: true,
    token: true,
  })
  .extend({ figures: figuresJson });
type SetFiguresRow = z.infer<typeof setFiguresRow>;

/** Every token set (current or not) of these emails with its figures, unordered. */
const setFigures = async (
  db: Db,
  emails: readonly string[],
  walk: Walk
): Promise<SetFiguresRow[]> => {
  const countedIf = counted(SET_HOST.joined);
  const own =
    walk === "all"
      ? `SELECT ${figures(countedIf)} FROM events e WHERE e.recipient_token = r.token`
      : `SELECT ${figures("1", "NULL")} FROM events e
         WHERE e.recipient_token = r.token AND ${countedIf}`;
  return await many(
    db
      .prepare(
        `SELECT r.message_token, r.token, r.address, r.position, r.current,
           (${own}) AS figures
         FROM messages m CROSS JOIN recipients r
         WHERE m.token IN ${SCOPED} AND r.message_token = m.token`
      )
      .bind(JSON.stringify(emails)),
    setFiguresRow
  );
};

const earliest = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? (a ?? b) : Math.min(a, b);
const latest = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? (a ?? b) : Math.max(a, b);
const sum = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : a + b;

/** One listed email: its summary, and its current known addresses in draft order. */
export interface ListedEmail {
  summary: Omit<MessageSummary, "events">;
  /** Every event of the email; null when the list walked only counted ones. */
  events: number | null;
  addresses: string[];
}

/** A list of emails, and the counted opens the re-open signal and hints need. */
export interface Listing {
  emails: ListedEmail[];
  /** Oldest first, as countedOpens({ emails }) gives them. */
  opens: CountedOpenRow[];
}

/**
 * Adds up an email's token sets (every one: removed recipients' events still count)
 * and its message-level events. `opened_by`, `recipients` and `addresses` take current
 * sets.
 */
const listedEmail = (
  { own, ...message }: ListedRow,
  sets: readonly SetFiguresRow[]
): ListedEmail => {
  const current = sets.filter((set) => set.current === 1);
  let total = own;
  for (const { figures: f } of sets) {
    total = {
      clicks: total.clicks + f.clicks,
      counted: [],
      events: sum(total.events, f.events),
      firstOpen: earliest(total.firstOpen, f.firstOpen),
      lastClick: latest(total.lastClick, f.lastClick),
      lastOpen: latest(total.lastOpen, f.lastOpen),
      opens: total.opens + f.opens,
    };
  }
  return {
    addresses: current.map((set) => set.address).filter((a) => a !== ""),
    events: total.events,
    summary: {
      ...message,
      clicks: total.clicks,
      first_open: total.firstOpen,
      last_open: total.lastOpen,
      opened_by: current.filter(
        (set) => set.figures.opens + set.figures.clicks > 0
      ).length,
      opens: total.opens,
      recipient_unknown: current.some((set) => set.address === "") ? 1 : 0,
      recipients: current.length,
    },
  };
};

/**
 * The emails of a list with their figures, and the counted opens of their current token
 * sets and message-level tokens, plus every open to their addresses on other emails: the
 * opens countedOpens({ emails }) gives, as far as the hints and re-opens of these emails
 * go. Those other opens only place preload hints (src/preload.ts), so they are read only
 * in the hints' time window, and only when the list may leave emails with events out:
 * the usual list holds every email with events while it is shorter than `limit`.
 */
export const listing = async (
  db: Db,
  limit: number,
  listed: Listed = "listed",
  walk: Walk = "all"
): Promise<Listing> => {
  const rows = await listedMessages(db, limit, listed, walk);
  const tokens = rows.map((m) => m.token);
  const complete = listed === "listed" && rows.length < limit;
  const sets = await setFigures(db, tokens, walk);
  const ordered = sets.toSorted((a, b) => a.position - b.position);
  const bySet = new Map<string, SetFiguresRow[]>();
  for (const set of ordered) {
    bySet.set(set.message_token, [
      ...(bySet.get(set.message_token) ?? []),
      set,
    ]);
  }
  const opens = [
    ...rows.flatMap((m) =>
      opensOf(m.own, {
        address: null,
        message_token: m.token,
        recipient_token: null,
      })
    ),
    ...ordered
      .filter((set) => set.current === 1)
      .flatMap((set) =>
        opensOf(set.figures, {
          address: set.address,
          message_token: set.message_token,
          recipient_token: set.token,
        })
      ),
  ];
  const window = complete ? null : hintWindow(opens);
  const others = window ? await otherEmailOpens(db, tokens, window) : [];
  return {
    emails: rows.map((m) => listedEmail(m, bySet.get(m.token) ?? [])),
    opens: byTime([...opens, ...others]),
  };
};

/** A listed email's summary, with its count of every event (a list that walked all). */
export const withEvents = ({ summary, events }: ListedEmail): MessageSummary =>
  messageSummary.parse({ ...summary, events });

/**
 * Sent emails (or ones with events), or with `unsent` every email not marked sent, with
 * summaries. Opens and clicks count only events
 * marked counted (probable humans and on-open proxies) and not duplicate; the timeline
 * keeps every row.
 */
export const listMessages = async (
  db: Db,
  limit: number,
  listed: Listed = "listed"
): Promise<MessageSummary[]> => {
  const { emails } = await listing(db, limit, listed);
  return emails.map(withEvents);
};

export interface MessageDetail {
  message: MessageRow;
  links: LinkRow[];
  recipients: RecipientRow[];
  events: EventRow[];
}

export const messageDetail = async (
  db: Db,
  token: string
): Promise<MessageDetail | null> => {
  const message = await findMessage(db, token);
  if (!message) {
    return null;
  }
  const [links, events, sets] = await Promise.all([
    many(
      db
        .prepare(
          "SELECT * FROM links WHERE message_token = ? ORDER BY position"
        )
        .bind(token),
      linkRow
    ),
    // Every rule but the token set's host, which the sets read beside give for free.
    many(
      db
        .prepare(
          `SELECT e.*, ${PREVIEW} AS preview, ${gmailSelf("1")} AS gmail_self, ${GMAIL_PREFETCH} AS gmail_prefetch FROM events e
           JOIN messages m ON m.token = e.message_token
           WHERE e.message_token = ? ORDER BY e.at, e.id`
        )
        .bind(token),
      eventRow
    ),
    recipientSets(db, token),
  ]);
  const otherHost = new Set(
    sets.recipients
      .filter((set) => set.mail_host === "other")
      .map((set) => set.token)
  );
  // Preview and Gmail self rules apply only on read; raw events stay intact.
  const read = events.map((row) => {
    const e = {
      ...row,
      gmail_self:
        row.gmail_self === 1 &&
        row.recipient_token !== null &&
        otherHost.has(row.recipient_token)
          ? 1
          : 0,
    };
    if (e.preview === 1) {
      return { ...e, counted: 0 };
    }
    if (e.gmail_prefetch === 1) {
      return { ...e, counted: 0 };
    }
    if (e.gmail_self === 1) {
      return { ...e, class: "self" as const, counted: 0, gmail_self: 1 };
    }
    return e;
  });
  return { events: read, links, message, recipients: sets.recipients };
};

/** People's token sets and the counted opens through them. */
export interface Activity {
  rows: RecipientActivityRow[];
  /** Oldest first: every counted open to these addresses (none is on an unlisted email). */
  opens: CountedOpenRow[];
}

/**
 * One row per current token set of a known address (one person on one listed email),
 * with that set's counted figures and opens; for one address, or for everyone. Shared
 * copies to several people (address '') and message-level tokens belong to no person.
 * An email that is not listed has no events, so these are every open to the addresses.
 */
export const activity = async (
  db: Db,
  address: string | null = null
): Promise<Activity> => {
  const statement = db.prepare(
    `SELECT r.address, r.token AS recipient_token, m.token AS message_token, m.subject,
       m.sent_at, m.created_at,
       (SELECT ${figures("1", "NULL")} FROM events e
         WHERE e.recipient_token = r.token AND ${counted(SET_HOST.joined)}) AS figures
     FROM recipients r JOIN messages m ON m.token = r.message_token
     WHERE r.current = 1 AND ${address === null ? "r.address != ''" : "r.address = ?1"}
       AND ${LISTED}
     ORDER BY COALESCE(m.sent_at, m.created_at) DESC`
  );
  const sets = await many(
    address === null ? statement : statement.bind(address),
    recipientActivityRow
      .pick({
        address: true,
        created_at: true,
        message_token: true,
        recipient_token: true,
        sent_at: true,
        subject: true,
      })
      .extend({ figures: figuresJson })
  );
  return {
    opens: byTime(
      sets.flatMap((set) =>
        opensOf(set.figures, {
          address: set.address,
          message_token: set.message_token,
          recipient_token: set.recipient_token,
        })
      )
    ),
    rows: sets.map(({ figures: f, ...row }) =>
      recipientActivityRow.parse({
        ...row,
        clicks: f.clicks,
        first_open: f.firstOpen,
        last_click: f.lastClick,
        last_open: f.lastOpen,
        opens: f.opens,
      })
    ),
  };
};

/** The rows of `activity`, for one address or for everyone. */
export const recipientActivity = async (
  db: Db,
  address: string | null = null
): Promise<RecipientActivityRow[]> => {
  const { rows } = await activity(db, address);
  return rows;
};

/** The message that owns an image token (a token set's or a message-level one). */
export const pixelOwner = async (
  db: Db,
  imageToken: string
): Promise<MessageRow | null> => {
  const pixel = await findPixel(db, imageToken);
  return pixel ? await findMessage(db, pixel.message_token) : null;
};

const setLinkRow = linkRow.pick({ token: true, url: true });

/**
 * The destinations and redirect tokens of the token set an image token belongs to: a
 * recipient's (or shared) set, or the message-level links for a message token.
 */
export const tokenSetLinks = async (
  db: Db,
  imageToken: string
): Promise<{ url: string; token: string }[]> =>
  await many(
    db
      .prepare(
        `SELECT l.url, rl.token FROM recipient_links rl JOIN links l ON l.token = rl.link_token
         WHERE rl.recipient_token = ?1
         UNION ALL
         SELECT url, token FROM links WHERE message_token = ?1`
      )
      .bind(imageToken),
    setLinkRow
  );

/**
 * Every image token of each email not marked sent: its token sets' (current or not) and
 * its own message-level one, so a sent copy can be matched by the image it carries.
 */
export const unsentImageTokens = async (
  db: Db
): Promise<Map<string, string[]>> => {
  const rows = await many(
    db.prepare(
      `SELECT r.message_token, r.token, r.position FROM messages m
       CROSS JOIN recipients r WHERE m.sent_at IS NULL AND r.message_token = m.token`
    ),
    recipientRow.pick({ message_token: true, position: true, token: true })
  );
  const byMessage = new Map<string, string[]>();
  // In draft order; sorted here, where SQL would pay a D1 row per set to sort.
  for (const row of rows.toSorted((a, b) => a.position - b.position)) {
    byMessage.set(row.message_token, [
      ...(byMessage.get(row.message_token) ?? [row.message_token]),
      row.token,
    ]);
  }
  return byMessage;
};

/**
 * What a token stands for, for `GET /api/tokens/<token>`: a recipient's image or redirect
 * (ADR-0003), or a message-level one from before 0002. Tokens are random, so at most one
 * row matches.
 */
export const tokenTarget = async (
  db: Db,
  token: string
): Promise<TokenTargetRow | null> =>
  await one(
    db
      .prepare(
        `SELECT t.*, (SELECT COUNT(*) FROM recipients r WHERE r.message_token = t.message_token
             AND r.current = 1 AND r.address != '') AS per_recipient
         FROM (
           SELECT 'image' AS kind, message_token, address, NULL AS url, NULL AS position
           FROM recipients WHERE token = ?1
           UNION ALL
           SELECT 'link', l.message_token, r.address, l.url, l.position FROM recipient_links rl
           JOIN links l ON l.token = rl.link_token
           JOIN recipients r ON r.token = rl.recipient_token WHERE rl.token = ?1
           UNION ALL
           SELECT 'image', token, NULL, NULL, NULL FROM messages WHERE token = ?1
           UNION ALL
           SELECT 'link', message_token, NULL, url, position FROM links WHERE token = ?1
         ) t LIMIT 1`
      )
      .bind(token),
    tokenTargetRow
  );

/** Exact, case-sensitive RFC Message-ID lookup for clean Sent copies. */
export const messageByMessageId = async (
  db: Db,
  id: string
): Promise<{ token: string } | null> =>
  await one(
    db
      .prepare("SELECT token FROM messages WHERE message_id = ? COLLATE BINARY")
      .bind(id),
    messageRow.pick({ token: true })
  );
