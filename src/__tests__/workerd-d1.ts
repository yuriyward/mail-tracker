/**
 * A local D1 in workerd (src/__tests__/workerd-d1.jsonc) and a Db over it that adds up
 * `meta.rows_read`, what Cloudflare bills, of every query. Used by rows-read.test.ts and
 * scripts/rows-read.ts.
 */
import { getPlatformProxy } from "wrangler";

import type { Db, Row, SqlValue, Statement } from "../env";

export interface D1Result {
  results: Row[];
  meta: { rows_read: number };
}
export interface D1Statement {
  bind: (...values: SqlValue[]) => D1Statement;
  all: () => Promise<D1Result>;
  run: () => Promise<D1Result>;
}
export interface D1 {
  prepare: (sql: string) => D1Statement;
  batch: (statements: D1Statement[]) => Promise<D1Result[]>;
}

/** A read as it ran: its SQL and bound values, for EXPLAIN QUERY PLAN. */
export interface Read {
  sql: string;
  values: SqlValue[];
}

export interface Counter {
  rowsRead: number;
  queries: number;
  reads: Read[];
}

/** A D1 statement as this Worker's Statement, adding its `meta.rows_read` to `counter`. */
const wrap = (s: D1Statement, counter: Counter, read: Read): Statement => {
  const all = async (): Promise<Row[]> => {
    const { meta, results } = await s.all();
    counter.rowsRead += meta.rows_read;
    counter.queries += 1;
    counter.reads.push(read);
    return results;
  };
  return {
    all: async () => ({ results: await all() }),
    bind: (...values) => wrap(s.bind(...values), counter, { ...read, values }),
    first: async () => {
      const [row] = await all();
      return row ?? null;
    },
    run: async () => await s.run(),
  };
};

/** The D1 binding as this Worker's Db, adding up `meta.rows_read` of every read. */
export const counting = (d1: D1): Db & Counter => {
  const db: Db & Counter = {
    batch: async () => await Promise.reject(new Error("not used on read")),
    prepare: (sql) => wrap(d1.prepare(sql), db, { sql, values: [] }),
    queries: 0,
    reads: [],
    rowsRead: 0,
  };
  return db;
};

export interface LocalD1 {
  d1: D1;
  dispose: () => Promise<void>;
}

/** A fresh, empty, in-memory D1 in workerd. */
export const localD1 = async (): Promise<LocalD1> => {
  const proxy = await getPlatformProxy<{ DB: D1 }>({
    configPath: `${import.meta.dir}/workerd-d1.jsonc`,
    envFiles: [],
    persist: false,
    remoteBindings: false,
  });
  return {
    d1: proxy.env.DB,
    dispose: async () => {
      await proxy.dispose();
    },
  };
};

/** Runs statements in batches D1 accepts. */
export const batched = async (
  d1: D1,
  statements: D1Statement[],
  size = 100
): Promise<void> => {
  for (let i = 0; i < statements.length; i += size) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- in order: children after parents.
    await d1.batch(statements.slice(i, i + size));
  }
};

/**
 * Query plan lines that scan the events table (aliases `e`, `x`, or none) rather than
 * searching it through an index; `explain` gives a statement's EXPLAIN QUERY PLAN lines.
 */
export const eventScans = (
  reads: readonly Read[],
  explain: (read: Read) => string[]
): string[] =>
  [...new Map(reads.map((read) => [read.sql, read])).values()].flatMap((read) =>
    explain(read)
      .filter((line) => /^SCAN (?:e|x|events)(?: |$)/u.test(line))
      .map((line) => `${line} in ${read.sql.slice(0, 80)}`)
  );
