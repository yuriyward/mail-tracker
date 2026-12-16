/**
 * The narrowed reads (src/store.ts, src/views.ts) give what reading every counted open
 * gives: re-opens per email and per person, and the Gmail preload hints, also for a list
 * cut short by its limit and for the unsent list, where opens on emails off the list
 * place hints. Every statement the read endpoints run searches events through an index.
 * Synthetic emails in workerd's own D1 (src/__tests__/workerd-d1.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { reopensByEmail } from "../dashboard-data";
import type { SqlValue } from "../env";
import { peopleOf } from "../people";
import { preloadHints } from "../preload";
import { NO_REOPENS } from "../reopen";
import { countedOpens, recipientActivity } from "../store";
import type { Listed, Walk } from "../store";
import { detailView, listView, peopleView, personView } from "../views";
import { testDb } from "./d1";
import { HOUR, START } from "./harness";
import type { D1, D1Statement, LocalD1, Read } from "./workerd-d1";
import { batched, counting, eventScans, localD1 } from "./workerd-d1";

const tokenOf = (name: string): string => name.padEnd(22, "x").slice(0, 22);
const ALPHA = tokenOf("alpha");
const BRAVO = tokenOf("bravo");
const CHARLIE = tokenOf("charlie");
const DELTA = tokenOf("delta");
const FOXTROT = tokenOf("foxtrot");
const ALEX = "alex@example.test";
const SAM = "sam@example.test";
const GMAIL = "on-open image proxy (GoogleImageProxy)";
const GMAIL_UA = "Mozilla/5.0 (via ggpht.com GoogleImageProxy)";

const setOf = (email: string, position: number): string =>
  tokenOf(`${email.slice(0, 8)}-${position}`);

interface Email {
  token: string;
  sentAt: number | null;
  createdAt?: number;
  /** One token set per address; '' is a shared copy. */
  addresses: string[];
  host?: "google" | "other";
}

const email = (d1: D1, e: Email): D1Statement[] => [
  d1
    .prepare(
      `INSERT INTO messages (token, draft_id, subject, created_at, sent_at)
       VALUES (?, ?, 'Synthetic subject', ?, ?)`
    )
    .bind(e.token, `draft-${e.token}`, e.createdAt ?? START, e.sentAt),
  ...e.addresses.map((address, position) =>
    d1
      .prepare(
        `INSERT INTO recipients (token, message_token, address, position, mail_host)
         VALUES (?, ?, ?, ?, ?)`
      )
      .bind(
        setOf(e.token, position),
        e.token,
        address,
        position,
        e.host ?? "google"
      )
  ),
];

interface Hit {
  email: string;
  /** The token set's position; null for a message-level token. */
  set: number | null;
  at: number;
  kind?: "open" | "click";
  gmail?: boolean;
  counted?: 0 | 1;
  duplicate?: 0 | 1;
}

const hit = (d1: D1, h: Hit): D1Statement =>
  d1
    .prepare(
      `INSERT INTO events (message_token, kind, at, method, user_agent, class, reason,
         counted, duplicate, recipient_token)
       VALUES (?, ?, ?, 'GET', ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      h.email,
      h.kind ?? "open",
      h.at,
      h.gmail === true ? GMAIL_UA : "Mozilla/5.0",
      h.gmail === true ? "proxy" : "human",
      h.gmail === true ? GMAIL : "browser",
      h.counted ?? 1,
      h.duplicate ?? 0,
      h.set === null ? null : setOf(h.email, h.set)
    );

/**
 * Alpha (newest) to Alex and Sam; Bravo to Alex; Foxtrot to Alex, never marked sent but
 * opened; Charlie a shared copy hosted elsewhere; Delta with message-level tokens only.
 * Gmail opens 4-5 s after one on Bravo are possible preloads, so Alpha's and Foxtrot's
 * late opens are no re-opens, though they come more than six hours after the first.
 */
const fixture = (d1: D1): D1Statement[] => [
  ...email(d1, {
    addresses: [ALEX, SAM],
    sentAt: START + 5 * HOUR,
    token: ALPHA,
  }),
  ...email(d1, { addresses: [ALEX], sentAt: START + HOUR, token: BRAVO }),
  ...email(d1, {
    addresses: [ALEX],
    createdAt: START + 3 * HOUR,
    sentAt: null,
    token: FOXTROT,
  }),
  ...email(d1, {
    addresses: [""],
    host: "other",
    sentAt: START,
    token: CHARLIE,
  }),
  ...email(d1, { addresses: [], sentAt: START, token: DELTA }),
  hit(d1, { at: START + 6 * HOUR, email: ALPHA, gmail: true, set: 0 }),
  hit(d1, { at: START + 14 * HOUR - 4000, email: BRAVO, gmail: true, set: 0 }),
  hit(d1, { at: START + 14 * HOUR, email: ALPHA, gmail: true, set: 0 }),
  hit(d1, {
    at: START + 14 * HOUR + 1000,
    duplicate: 1,
    email: ALPHA,
    gmail: true,
    set: 0,
  }),
  hit(d1, { at: START + 7 * HOUR, email: ALPHA, set: 1 }),
  hit(d1, { at: START + 9 * HOUR, email: ALPHA, set: 1 }),
  hit(d1, { at: START + 9 * HOUR, email: ALPHA, kind: "click", set: 1 }),
  hit(d1, { at: START + 8 * HOUR, counted: 0, email: ALPHA, set: 0 }),
  hit(d1, { at: START + 4 * HOUR, email: FOXTROT, gmail: true, set: 0 }),
  hit(d1, { at: START + 12 * HOUR - 5000, email: BRAVO, gmail: true, set: 0 }),
  hit(d1, { at: START + 12 * HOUR, email: FOXTROT, gmail: true, set: 0 }),
  hit(d1, { at: START + 2 * HOUR, email: CHARLIE, gmail: true, set: 0 }),
  hit(d1, { at: START + 3 * HOUR, email: CHARLIE, set: 0 }),
  hit(d1, { at: START + HOUR, email: DELTA, set: null }),
  hit(d1, { at: START + 3 * HOUR, email: DELTA, set: null }),
];

let local: LocalD1;

beforeAll(async () => {
  local = await localD1();
  const schema = testDb()
    .sqlite.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"
    )
    .all();
  await batched(
    local.d1,
    schema.map(({ sql }) => local.d1.prepare(sql))
  );
  await batched(local.d1, fixture(local.d1));
}, 30_000);

afterAll(async () => {
  await local.dispose();
});

/** What reading every counted open gives (the read before the narrowed scopes). */
const reference = async () => {
  const every = await countedOpens(counting(local.d1));
  return { hints: preloadHints(every), ...reopensByEmail(every) };
};

const LISTS: [Listed, number, Walk][] = [
  ["listed", 10, "all"],
  ["listed", 10, "counted"],
  ["listed", 1, "all"],
  ["listed", 2, "counted"],
  ["unsent", 10, "all"],
];

describe("narrowed reads give what every open gives", () => {
  test.each(LISTS)(
    "%s list of %d (%s): re-opens per email",
    async (listed, limit, walk) => {
      const { byEmail } = await reference();
      const view = await listView(counting(local.d1), limit, listed, walk);
      expect(view.messages.length).toBeGreaterThan(0);
      for (const m of view.messages) {
        expect({ last: m.lastReopen, n: m.reopens, token: m.token }).toEqual({
          last: byEmail.get(m.token)?.lastReopen ?? null,
          n: byEmail.get(m.token)?.reopens ?? 0,
          token: m.token,
        });
      }
    }
  );

  test("the cases are there: preloads that are no re-opens, and re-opens", async () => {
    const { byEmail } = await reference();
    expect(byEmail.get(ALPHA)?.reopens).toBe(1);
    expect(byEmail.get(FOXTROT)).toBeUndefined();
    expect(byEmail.get(DELTA)?.reopens).toBe(1);
    const { messages } = await listView(counting(local.d1), 1);
    const [first] = messages;
    expect(first?.token).toBe(ALPHA);
    const unsent = await listView(counting(local.d1), 10, "unsent");
    expect(unsent.messages.map((m) => m.token)).toEqual([FOXTROT]);
  });

  test("the dashboard's counted-only walk gives the read API's list", async () => {
    const db = counting(local.d1);
    const all = await listView(db, 10, "listed", "all");
    const countedOnly = await listView(db, 10, "listed", "counted");
    expect(countedOnly.messages).toEqual(all.messages);
    expect(countedOnly.summaries).toBeNull();
    const alpha = all.summaries?.find((m) => m.token === ALPHA);
    expect(alpha).toMatchObject({
      clicks: 1,
      events: 7,
      opened_by: 2,
      opens: 4,
    });
  });

  test.each([ALPHA, BRAVO, CHARLIE, DELTA, FOXTROT])(
    "detail %s: preload hints on its events",
    async (token) => {
      const { hints } = await reference();
      const view = await detailView(counting(local.d1), token);
      const ids = new Set(view?.detail.events.map((e) => e.id));
      const own = (m: ReadonlyMap<number, string>) =>
        [...m].filter(([id]) => ids.has(id)).toSorted(([a], [b]) => a - b);
      expect(own(view?.preloads ?? new Map())).toEqual(own(hints));
    }
  );

  test("people and a person: re-opens per token set", async () => {
    const db = counting(local.d1);
    const { bySet } = await reference();
    expect(await peopleView(db)).toEqual(
      peopleOf(await recipientActivity(db), bySet)
    );
    const alex = await personView(db, ALEX);
    for (const e of alex?.emails ?? []) {
      expect(e.reopens).toBe(
        (bySet.get(setOf(e.token, 0)) ?? NO_REOPENS).reopens
      );
    }
    expect(alex?.emails.map((e) => e.token)).toEqual([ALPHA, FOXTROT, BRAVO]);
  });
});

test("every statement of the read endpoints searches events through an index", async () => {
  const db = counting(local.d1);
  await Promise.all([
    ...LISTS.map(
      async ([listed, limit, walk]) => await listView(db, limit, listed, walk)
    ),
    ...[ALPHA, BRAVO, CHARLIE, DELTA, FOXTROT].map(
      async (token) => await detailView(db, token)
    ),
    peopleView(db),
    personView(db, ALEX),
  ]);
  const { sqlite } = testDb();
  const explain = (read: Read): string[] =>
    sqlite
      .query<{ detail: string }, SqlValue[]>(`EXPLAIN QUERY PLAN ${read.sql}`)
      .all(...read.values)
      .map((row) => row.detail);
  expect(db.reads.length).toBeGreaterThan(20);
  expect(eventScans(db.reads, explain)).toEqual([]);
});
