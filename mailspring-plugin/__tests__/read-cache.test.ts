/**
 * Answers that cannot change are kept longer than READ_REFRESH_MS: a found token for the
 * plugin's lifetime, and a not-found Message-ID for UNTRACKED_CACHE_MS once the message
 * is past REGISTRATION_GRACE_MS. Everything else, failures included, keeps the 60 s cache.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { JsonValue } from "mailspring-exports";

import { READ_TOKEN } from "../../src/__tests__/harness";
import {
  READ_REFRESH_MS,
  REGISTRATION_GRACE_MS,
  UNTRACKED_CACHE_MS,
  createReadClient,
} from "../src/read-client";
import { lookup } from "../src/registry";
import type { ConfigStore } from "../src/registry";
import { createFixture, draft, DRAFT_ID } from "./fixture";

const START = 1_800_000_000_000;

beforeAll(() => {
  GlobalRegistrator.register();
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

test("a found token is kept for the plugin's lifetime; the detail still refreshes", async () => {
  const f = await createFixture();
  await f.compose();
  const url = lookup(f.config, DRAFT_ID)?.recipients["alex@example.com"]
    ?.imageUrl;
  const paths: string[] = [];
  let clock = START;
  const client = createReadClient({
    config: f.config,
    loadBody: async () => await Promise.resolve(`<img src="${url}">`),
    now: () => clock,
    settings: () => ({ ...f.state.settings, readToken: READ_TOKEN }),
    transport: async (call) => {
      paths.push(new URL(call.url).pathname);
      const response = await f.h.call(new URL(call.url).pathname, {
        headers: { Authorization: `Bearer ${call.token}` },
      });
      return { body: await response.text(), status: response.status };
    },
  });
  const sent = draft({
    categories: () => [{ role: "sent" }],
    draft: false,
    headerMessageId: "external@example.test",
  });
  delete sent.body;
  await client.read(sent);
  clock += 30 * 24 * 60 * 60_000;
  await client.read(sent);
  const tokens = paths.filter((p) => p.startsWith("/api/tokens/"));
  expect(tokens).toHaveLength(1);
  expect(paths.filter((p) => !p.startsWith("/api/tokens/"))).toHaveLength(2);
});

/** No saved registrations: the message is looked up by its Message-ID. */
const noConfig: ConfigStore = {
  get: (keyPath) => new Map<string, JsonValue>().get(keyPath),
  set: () => {
    // Nothing is saved.
  },
};

const notFoundClient = (status: number | "offline") => {
  let calls = 0;
  let clock = START;
  const client = createReadClient({
    config: noConfig,
    loadBody: async () => await Promise.resolve("<p>Untracked</p>"),
    now: () => clock,
    settings: () => ({
      apiToken: "synthetic-write-token",
      apiUrl: "https://track.example.test",
      enabled: true,
      readToken: READ_TOKEN,
    }),
    transport: async () => {
      calls += 1;
      if (status === "offline") {
        throw new Error("synthetic offline");
      }
      return await Promise.resolve({ body: "{}", status });
    },
  });
  return {
    advance: (ms: number) => {
      clock += ms;
    },
    calls: () => calls,
    client,
  };
};

const sentAt = (age: number | null) => {
  const message = draft({
    body: "",
    categories: () => [{ role: "sent" }],
    draft: false,
    headerMessageId: "untracked@example.test",
  });
  if (age !== null) {
    message.date = new Date(START - age);
  }
  return message;
};

test("an untracked message's not-found Message-ID is kept for hours once it is old", async () => {
  const { advance, calls, client } = notFoundClient(404);
  const old = sentAt(REGISTRATION_GRACE_MS);
  expect(await client.read(old)).toBeNull();
  advance(UNTRACKED_CACHE_MS - 1);
  expect(await client.read(old)).toBeNull();
  expect(calls()).toBe(1);
  advance(1);
  await client.read(old);
  expect(calls()).toBe(2);
});

test.each([
  ["a message sent minutes ago (it may be registered late)", 404, 5 * 60_000],
  ["a message without a date", 404, null],
  ["an HTTP error", 500, REGISTRATION_GRACE_MS],
  ["no answer", "offline", REGISTRATION_GRACE_MS],
] as const)(
  "the Message-ID answer for %s keeps the 60 s cache",
  async (_, status, age) => {
    const { advance, calls, client } = notFoundClient(status);
    const message = sentAt(age);
    await client.read(message);
    advance(READ_REFRESH_MS - 1);
    await client.read(message);
    expect(calls()).toBe(1);
    advance(1);
    await client.read(message);
    expect(calls()).toBe(2);
  }
);
