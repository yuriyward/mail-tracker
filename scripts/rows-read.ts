/**
 * D1 rows read per read request, measured on a copy of a database in a local workerd D1.
 *
 *   bun scripts/rows-read.ts <dump.sql> --out <results.json> [--against <before.json>]
 *
 * `dump.sql` is a `wrangler d1 export`; migrations of this checkout it has not applied
 * are applied on top. Every read endpoint of the plugin and the dashboard is called for
 * every email, token and person in the copy, and the rows read (`meta.rows_read`) and
 * the response of each call are written to `--out`. With `--against`, a results file
 * from another checkout (run the same script there), prints the before/after table per
 * endpoint and compares every response byte for byte.
 *
 * The results hold the responses, so a copy of real data stays real data: write them
 * outside the repository. The script prints counts and endpoint names only.
 */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { Jwt } from "hono/utils/jwt";
import type { HonoJsonWebKey } from "hono/utils/jwt/jws";
import { z } from "zod";

import type { D1, D1Statement, Read } from "../src/__tests__/workerd-d1";
import {
  batched,
  counting,
  eventScans,
  localD1,
} from "../src/__tests__/workerd-d1";
import { createApp } from "../src/app";
import type { Bindings, SqlValue } from "../src/env";

const MIGRATIONS = path.join(import.meta.dir, "..", "migrations");
/** Parents before children, so foreign keys hold while copying. */
const TABLES = [
  "messages",
  "links",
  "recipients",
  "recipient_links",
  "events",
] as const;
const ORIGIN = "https://track.example.test";
const READ_TOKEN = "rows-read-token";
const TEAM = "rows-read.cloudflareaccess.com";
const AUD = "rows-read-aud";
/** A fixed clock, so `updated` is the same in every run. */
const NOW = 1_900_000_000_000;

const callSchema = z.object({
  body: z.string(),
  endpoint: z.string(),
  key: z.string(),
  queries: z.number(),
  rows: z.number(),
  status: z.number(),
});
type Call = z.infer<typeof callSchema>;

/** The dump in SQLite, with this checkout's migrations it has not applied. */
const loadDump = (file: string): Database => {
  const sqlite = new Database(":memory:");
  sqlite.run(readFileSync(file, "utf-8"));
  const applied = new Set(
    sqlite
      .query<{ name: string }, []>("SELECT name FROM d1_migrations")
      .all()
      .map((row) => row.name)
  );
  for (const name of readdirSync(MIGRATIONS).toSorted()) {
    if (!applied.has(name)) {
      sqlite.run(readFileSync(path.join(MIGRATIONS, name), "utf-8"));
    }
  }
  return sqlite;
};

/** The schema and rows of `sqlite` into the empty D1. */
const copyInto = async (sqlite: Database, d1: D1): Promise<void> => {
  const schema = sqlite
    .query<{ sql: string }, []>(
      `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
         AND tbl_name != 'd1_migrations' ORDER BY type = 'trigger', rowid`
    )
    .all();
  await batched(
    d1,
    schema.map(({ sql }) => d1.prepare(sql))
  );
  for (const table of TABLES) {
    const rows = sqlite
      .query<Record<string, SqlValue>, []>(`SELECT * FROM ${table}`)
      .all();
    const statements: D1Statement[] = rows.map((row) => {
      const columns = Object.keys(row);
      return d1
        .prepare(
          `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
        )
        .bind(...Object.values(row));
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- tables in order: parents before children.
    await batched(d1, statements);
  }
};

const column = (sqlite: Database, sql: string): string[] =>
  sqlite
    .query<{ v: string }, []>(sql)
    .all()
    .map((row) => row.v);

/** Every call to make, by endpoint: path and the key it is reported under (its index). */
const plan = (sqlite: Database): [string, string[]][] => {
  const messages = column(
    sqlite,
    "SELECT token AS v FROM messages ORDER BY rowid"
  );
  const messageIds = column(
    sqlite,
    "SELECT message_id AS v FROM messages WHERE message_id IS NOT NULL ORDER BY rowid"
  );
  const tokens = column(
    sqlite,
    `SELECT token AS v FROM recipients UNION ALL SELECT token FROM recipient_links
     UNION ALL SELECT token FROM messages UNION ALL SELECT token FROM links`
  );
  const people = column(
    sqlite,
    "SELECT DISTINCT address AS v FROM recipients WHERE address != '' ORDER BY address"
  );
  const misses = messages.map((_, i) => `<untracked-${i}@example.invalid>`);
  const enc = encodeURIComponent;
  return [
    [
      "plugin detail /api/messages/:token",
      messages.map((t) => `/api/messages/${enc(t)}`),
    ],
    [
      "plugin by-message-id (hit)",
      messageIds.map((id) => `/api/messages/by-message-id/${enc(id)}`),
    ],
    [
      "plugin by-message-id (miss)",
      misses.map((id) => `/api/messages/by-message-id/${enc(id)}`),
    ],
    [
      "plugin tokens /api/tokens/:t",
      tokens.map((t) => `/api/tokens/${enc(t)}`),
    ],
    ["api list /api/messages", ["/api/messages"]],
    ["api list unsent /api/messages?unsent=1", ["/api/messages?unsent=1"]],
    ["api people /api/people", ["/api/people"]],
    [
      "api person /api/people/:address",
      people.map((a) => `/api/people/${enc(a)}`),
    ],
    ["dashboard list /app/data", ["/app/data"]],
    [
      "dashboard detail /app/messages/:token/data",
      messages.map((t) => `/app/messages/${enc(t)}/data`),
    ],
    ["dashboard people /app/people/data", ["/app/people/data"]],
    [
      "dashboard person /app/people/:address/data",
      people.map((a) => `/app/people/${enc(a)}/data`),
    ],
  ];
};

const accessKeys = async () => {
  const pair = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"]
  );
  const publicKey: HonoJsonWebKey = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    alg: "RS256",
    kid: "rows-read",
  };
  const now = Math.floor(Date.now() / 1000);
  const assertion = await Jwt.sign(
    {
      aud: AUD,
      exp: now + 3600,
      iat: now,
      iss: `https://${TEAM}`,
      sub: "owner",
    },
    {
      ...(await crypto.subtle.exportKey("jwk", pair.privateKey)),
      alg: "RS256",
      kid: "rows-read",
    },
    "RS256"
  );
  return { assertion, publicKey };
};

interface Measured {
  calls: Call[];
  reads: Read[];
}

const measure = async (sqlite: Database): Promise<Measured> => {
  const local = await localD1();
  try {
    await copyInto(sqlite, local.d1);
    const { assertion, publicKey } = await accessKeys();
    const app = createApp({
      jwks: async () => await Promise.resolve([publicKey]),
      now: () => NOW,
    });
    const calls: Call[] = [];
    const reads: Read[] = [];
    for (const [endpoint, paths] of plan(sqlite)) {
      for (const [index, route] of paths.entries()) {
        const db = counting(local.d1);
        const env: Bindings = {
          ACCESS_AUD: AUD,
          ACCESS_TEAM_DOMAIN: TEAM,
          API_READ_TOKEN: READ_TOKEN,
          DB: db,
        };
        const headers = route.startsWith("/app/")
          ? { "Cf-Access-Jwt-Assertion": assertion }
          : { Authorization: `Bearer ${READ_TOKEN}` };
        // One call at a time, so each one's rows read are its own.
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
        const response = await app.request(
          new Request(`${ORIGIN}${route}`, { headers }),
          undefined,
          env
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above.
        const body = await response.text();
        calls.push({
          body,
          endpoint,
          key: String(index),
          queries: db.queries,
          rows: db.rowsRead,
          status: response.status,
        });
        reads.push(...db.reads);
      }
    }
    return { calls, reads };
  } finally {
    await local.dispose();
  }
};

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

const byEndpoint = (calls: Call[]): Map<string, Call[]> => {
  const map = new Map<string, Call[]>();
  for (const call of calls) {
    map.set(call.endpoint, [...(map.get(call.endpoint) ?? []), call]);
  }
  return map;
};

const stats = (calls: Call[] | undefined): string => {
  if (!calls || calls.length === 0) {
    return "-";
  }
  const rows = calls.map((c) => c.rows);
  const queries = calls.map((c) => c.queries);
  return `${median(rows)} / ${Math.max(...rows)} (q ${median(queries)})`;
};

type JsonValue = z.infer<ReturnType<typeof z.json>>;
const jsonObject = z.record(z.string(), z.json());
const jsonArray = z.array(z.json());

/** Where two JSON values first differ: a key, or an index, without the values. */
const firstKey = (a: JsonValue, b: JsonValue): string | null => {
  const objects = [jsonObject.safeParse(a), jsonObject.safeParse(b)] as const;
  const arrays = [jsonArray.safeParse(a), jsonArray.safeParse(b)] as const;
  if (objects[0].success && objects[1].success) {
    const [x, y] = [objects[0].data, objects[1].data];
    const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])];
    const key = keys.find((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
    return key === undefined ? "(key order)" : `.${key}`;
  }
  if (arrays[0].success && arrays[1].success) {
    const [x, y] = [arrays[0].data, arrays[1].data];
    const index = Array.from(
      { length: Math.max(x.length, y.length) },
      (_, i) => i
    ).find((i) => JSON.stringify(x[i]) !== JSON.stringify(y[i]));
    return `[${index ?? "?"}]`;
  }
  return null;
};

const parseJson = (body: string): JsonValue | null => {
  const parsed = z.json().safeParse(JSON.parse(body));
  return parsed.success ? parsed.data : null;
};

/** The JSON path where two bodies first differ, without their values. */
const firstDifference = (before: string, after: string): string => {
  let a = parseJson(before);
  let b = parseJson(after);
  let at = "$";
  for (let depth = 0; depth < 8 && a !== null && b !== null; depth += 1) {
    const step = firstKey(a, b);
    if (step === null || step === "(key order)") {
      return step === null ? at : `${at} ${step}`;
    }
    at += step;
    const key = step.startsWith(".") ? step.slice(1) : step.slice(1, -1);
    const pick = (value: JsonValue): JsonValue | null => {
      const object = jsonObject.safeParse(value);
      if (object.success) {
        return object.data[key] ?? null;
      }
      const array = jsonArray.safeParse(value);
      return array.success ? (array.data[Number(key)] ?? null) : null;
    };
    a = pick(a);
    b = pick(b);
  }
  return at;
};

const compare = (before: Call[], after: Call[]): void => {
  const was = byEndpoint(before);
  const now = byEndpoint(after);
  console.info(
    "| endpoint | calls | before: median / max rows (queries) | after |"
  );
  console.info("|---|---:|---:|---:|");
  for (const [endpoint, calls] of now) {
    console.info(
      `| ${endpoint} | ${calls.length} | ${stats(was.get(endpoint))} | ${stats(calls)} |`
    );
  }
  if (before.length === 0) {
    return;
  }
  const old = new Map(before.map((c) => [`${c.endpoint}#${c.key}`, c]));
  let compared = 0;
  const differ: string[] = [];
  for (const call of after) {
    const id = `${call.endpoint}#${call.key}`;
    const then = old.get(id);
    if (!then) {
      differ.push(`${id}: missing before`);
      continue;
    }
    compared += 1;
    if (then.status !== call.status || then.body !== call.body) {
      differ.push(
        `${id}: status ${then.status} -> ${call.status}, at ${firstDifference(then.body, call.body)}`
      );
    }
  }
  console.info(`\n${compared} responses compared, ${differ.length} differ`);
  for (const line of differ) {
    console.info(`  ${line}`);
  }
  if (before.length !== after.length) {
    console.info(`calls before ${before.length}, after ${after.length}`);
  }
};

const main = async (): Promise<void> => {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { against: { type: "string" }, out: { type: "string" } },
  });
  const [dump] = positionals;
  if (dump === undefined || values.out === undefined) {
    console.error(
      "usage: bun scripts/rows-read.ts <dump.sql> --out <results.json> [--against <before.json>]"
    );
    process.exit(2);
  }
  const sqlite = loadDump(dump);
  const { calls, reads } = await measure(sqlite);
  writeFileSync(values.out, JSON.stringify(calls));
  const statements = new Set(reads.map((read) => read.sql)).size;
  const scans = eventScans(reads, (read) =>
    sqlite
      .query<{ detail: string }, SqlValue[]>(`EXPLAIN QUERY PLAN ${read.sql}`)
      .all(...read.values)
      .map((row) => row.detail)
  );
  console.info(
    `EXPLAIN QUERY PLAN of ${statements} distinct statements: ${scans.length} scans of events`
  );
  for (const line of scans) {
    console.info(`  ${line.replaceAll(/\s+/gu, " ")}`);
  }
  console.info(`${calls.length} calls measured, written to ${values.out}`);
  const before =
    values.against === undefined
      ? []
      : z
          .array(callSchema)
          .parse(JSON.parse(readFileSync(values.against, "utf-8")));
  compare(before, calls);
};

await main();
