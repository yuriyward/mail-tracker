/**
 * A read about one email must read D1 rows in proportion to that email and its
 * recipients' addresses, not to every open ever stored (2026-12-14: one detail request
 * read every counted open, and the plugin polled it per visible thread). The rows are
 * counted by workerd's own D1 (`meta.rows_read`, what Cloudflare bills), and the scoped
 * reads must give the same preload hints and re-opens as reading every open.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { getPlatformProxy } from "wrangler";

import { reopensByEmail } from "../dashboard-data";
import type { Db, Row, SqlValue, Statement } from "../env";
import { preloadHints } from "../preload";
import { NO_REOPENS } from "../reopen";
import { countedOpens, countedOpensQuery, messageDetail } from "../store";
import { detailView, listView, personView } from "../views";
import { testDb } from "./d1";
import { HOUR, START } from "./harness";

interface D1Result {
  results: Row[];
  meta: { rows_read: number };
}
interface D1Statement {
  bind: (...values: SqlValue[]) => D1Statement;
  all: () => Promise<D1Result>;
  run: () => Promise<D1Result>;
}
interface D1 {
  prepare: (sql: string) => D1Statement;
  batch: (statements: D1Statement[]) => Promise<D1Result[]>;
}

interface Counter {
  rowsRead: number;
}

/** A D1 statement as this Worker's Statement, adding its `meta.rows_read` to `counter`. */
const wrap = (s: D1Statement, counter: Counter): Statement => {
  const all = async (): Promise<Row[]> => {
    const { meta, results } = await s.all();
    counter.rowsRead += meta.rows_read;
    return results;
  };
  return {
    all: async () => ({ results: await all() }),
    bind: (...values) => wrap(s.bind(...values), counter),
    first: async () => {
      const [row] = await all();
      return row ?? null;
    },
    run: async () => await s.run(),
  };
};

/** The D1 binding as this Worker's Db, adding up `meta.rows_read` of every query. */
const counting = (d1: D1): Db & Counter => {
  const db: Db & Counter = {
    batch: async () => await Promise.reject(new Error("not used on read")),
    prepare: (sql) => wrap(d1.prepare(sql), db),
    rowsRead: 0,
  };
  return db;
};

const GMAIL = "on-open image proxy (GoogleImageProxy)";
const GMAIL_UA = "Mozilla/5.0 (via ggpht.com GoogleImageProxy)";
const tokenOf = (name: string): string => name.padEnd(22, "x").slice(0, 22);
const TARGET = tokenOf("target");
const NEIGHBOUR = tokenOf("neighbour");
const ALEX = "alex@example.test";
const SAM = "sam@example.test";

interface Open {
  message: string;
  /** The token set; null for a message-level token. */
  set: string | null;
  at: number;
  proxy: boolean;
}

const open = (db: D1, o: Open): D1Statement =>
  db
    .prepare(
      `INSERT INTO events (message_token, kind, at, method, user_agent, class, reason,
         counted, duplicate, recipient_token)
       VALUES (?, 'open', ?, 'GET', ?, ?, ?, 1, 0, ?)`
    )
    .bind(
      o.message,
      o.at,
      o.proxy ? GMAIL_UA : "Mozilla/5.0",
      o.proxy ? "proxy" : "human",
      o.proxy ? GMAIL : "browser",
      o.set
    );

/** One sent email with one token set per address (named `<email>-<n>`). */
const email = (db: D1, token: string, addresses: string[]): D1Statement[] => [
  db
    .prepare(
      `INSERT INTO messages (token, draft_id, subject, created_at, sent_at)
       VALUES (?, ?, 'Synthetic subject', ?, ?)`
    )
    .bind(token, `draft-${token}`, START, START),
  ...addresses.map((address, position) =>
    db
      .prepare(
        `INSERT INTO recipients (token, message_token, address, position, mail_host)
         VALUES (?, ?, ?, ?, 'google')`
      )
      .bind(
        tokenOf(`${token.slice(0, 12)}-${position}`),
        token,
        address,
        position
      )
  ),
];

const setOf = (message: string, position: number): string =>
  tokenOf(`${message.slice(0, 12)}-${position}`);

/**
 * The target email to Alex and Sam, and a neighbour to Alex both opened in Gmail: the
 * neighbour's hit makes one of the target's a possible preload, which then is no re-open.
 */
const fixture = (db: D1): D1Statement[] => {
  const alex = setOf(TARGET, 0);
  const sam = setOf(TARGET, 1);
  const neighbour = setOf(NEIGHBOUR, 0);
  return [
    ...email(db, TARGET, [ALEX, SAM]),
    ...email(db, NEIGHBOUR, [ALEX]),
    open(db, { at: START + HOUR, message: TARGET, proxy: true, set: alex }),
    open(db, {
      at: START + 3 * HOUR,
      message: NEIGHBOUR,
      proxy: true,
      set: neighbour,
    }),
    open(db, {
      at: START + 3 * HOUR + 4000,
      message: TARGET,
      proxy: true,
      set: alex,
    }),
    open(db, { at: START + 8 * HOUR, message: TARGET, proxy: true, set: alex }),
    open(db, {
      at: START + 8 * HOUR + 3000,
      message: NEIGHBOUR,
      proxy: true,
      set: neighbour,
    }),
    open(db, { at: START + 2 * HOUR, message: TARGET, proxy: false, set: sam }),
    open(db, { at: START + 4 * HOUR, message: TARGET, proxy: false, set: sam }),
    open(db, { at: START + HOUR, message: TARGET, proxy: false, set: null }),
    open(db, {
      at: START + 5 * HOUR,
      message: TARGET,
      proxy: false,
      set: null,
    }),
  ];
};

/** `count` unrelated emails, each to its own address with a few Gmail and human opens. */
const unrelated = (db: D1, from: number, count: number): D1Statement[] =>
  Array.from({ length: count }, (_, i) => {
    const token = tokenOf(`other${from + i}`);
    const set = setOf(token, 0);
    return [
      ...email(db, token, [`person${from + i}@example.test`]),
      ...[1, 2, 9].map((h) =>
        open(db, { at: START + h * HOUR, message: token, proxy: h !== 2, set })
      ),
      open(db, { at: START + HOUR, message: token, proxy: false, set: null }),
    ];
  }).flat();

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1 }>>>;
let d1: D1;

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1 }>({
    configPath: `${import.meta.dir}/workerd-d1.jsonc`,
    envFiles: [],
    persist: false,
    remoteBindings: false,
  });
  d1 = proxy.env.DB;
  // The real migrations, statement by statement as SQLite stored them.
  const schema = testDb()
    .sqlite.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"
    )
    .all();
  await d1.batch(schema.map(({ sql }) => d1.prepare(sql)));
  await d1.batch(fixture(d1));
}, 30_000);

afterAll(async () => {
  await proxy.dispose();
});

/** Rows the detail read takes now, and what reading every open (before) took. */
const detailRows = async (): Promise<{ after: number; before: number }> => {
  const now = counting(d1);
  await detailView(now, TARGET);
  const then = counting(d1);
  await Promise.all([messageDetail(then, TARGET), countedOpens(then)]);
  return { after: now.rowsRead, before: then.rowsRead };
};

const eventIds = async (token: string): Promise<Set<number>> => {
  const detail = await messageDetail(counting(d1), token);
  return new Set(detail?.events.map((e) => e.id));
};

describe("reads scoped to one email", () => {
  test("hints and re-opens are those of reading every open", async () => {
    const db = counting(d1);
    const every = await countedOpens(db);
    const hints = preloadHints(every);
    const { byEmail, bySet } = reopensByEmail(every);
    const view = await detailView(db, TARGET);
    const ids = await eventIds(TARGET);
    const own = (m: ReadonlyMap<number, string>) =>
      [...m].filter(([id]) => ids.has(id));
    expect(own(view?.preloads ?? new Map())).toEqual(own(hints));
    expect(own(hints)).toHaveLength(1);
    const listed = await listView(db, 10);
    expect(listed.messages.length).toBeGreaterThan(1);
    for (const m of listed.messages) {
      expect(m.reopens).toEqual(byEmail.get(m.token)?.reopens ?? 0);
    }
    expect(byEmail.get(TARGET)?.reopens).toBe(3);
    const person = await personView(db, ALEX);
    for (const e of person?.emails ?? []) {
      const set = setOf(e.token, 0);
      expect(e.reopens).toBe((bySet.get(set) ?? NO_REOPENS).reopens);
    }
    expect(person?.emails).toHaveLength(2);
  });

  test("the detail read does not grow with unrelated emails", async () => {
    const small = await detailRows();
    await d1.batch(unrelated(d1, 0, 10));
    const ten = await detailRows();
    await d1.batch(unrelated(d1, 10, 190));
    const many = await detailRows();
    expect(ten.after).toBe(small.after);
    expect(many.after).toBe(small.after);
    // Reading every open, as before, grows with every email.
    expect(many.before).toBeGreaterThan(ten.before + 500);
    console.info("detail rows_read (before -> after):", { many, small, ten });
  }, 30_000);
});

test.each([
  ["one email", { emails: [TARGET] }],
  ["one person", { address: ALEX }],
] as const)(
  "%s: events are read through an index, never scanned",
  (_, scope) => {
    const { sql, value } = countedOpensQuery(scope);
    const plan = testDb()
      .sqlite.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(value ?? "")
      .map((row) => row.detail);
    expect(plan.some((d) => d.startsWith("SEARCH e USING INDEX"))).toBe(true);
    // Only the bound JSON list of tokens may be scanned, never a table.
    expect(
      plan.filter((d) => d.startsWith("SCAN") && !d.includes("json_each"))
    ).toEqual([]);
  }
);
