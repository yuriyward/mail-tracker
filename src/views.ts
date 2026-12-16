/**
 * Read-side views shared by the dashboard (/app/…/data) and the read API (/api): the email
 * list with addresses and re-opens, and the people view.
 */
import { listMessage, reopensByEmail } from "./dashboard-data";
import type { ListMessage, Person, PersonEmail } from "./dashboard-data";
import type { Db } from "./env";
import { peopleOf, personEmail, personOf } from "./people";
import { hintWindow, preloadHints } from "./preload";
import { normaliseAddress } from "./recipients";
import { NO_REOPENS, isCountedOpen } from "./reopen";
import type { Reopens } from "./reopen";
import type { CountedOpenRow, MessageSummary } from "./schema";
import type { Listed, MessageDetail, Walk } from "./store";
import {
  activity,
  listing,
  messageDetail,
  neighbourOpens,
  withEvents,
} from "./store";
import { isToken } from "./tokens";

export interface ListView {
  /** Null when the list walked only counted events (`counted`): no count of every event. */
  summaries: MessageSummary[] | null;
  messages: ListMessage[];
}

/**
 * The listed emails, newest first, each with its current addresses and re-opens. The
 * dashboard has no use for each email's count of every event, so it walks only the
 * counted ones (`counted`); the read API's rows carry the count (`all`).
 */
export const listView = async (
  db: Db,
  limit: number,
  listed: Listed = "listed",
  walk: Walk = "all"
): Promise<ListView> => {
  const { emails, opens } = await listing(db, limit, listed, walk);
  const { byEmail } = reopensByEmail(opens);
  return {
    messages: emails.map((e) =>
      listMessage(e.summary, {
        addresses: e.addresses,
        reopens: byEmail.get(e.summary.token) ?? NO_REOPENS,
      })
    ),
    summaries: walk === "all" ? emails.map(withEvents) : null,
  };
};

export interface DetailView {
  detail: MessageDetail;
  /** Possible Gmail preloads by event id: they compare this email with the others. */
  preloads: Map<number, string>;
}

/**
 * The email's own counted opens through its current token sets of a known address: the
 * only ones a preload hint takes (shared and message-level opens never do).
 */
const ownOpens = (detail: MessageDetail): CountedOpenRow[] => {
  const known = new Map(
    detail.recipients
      .filter((r) => r.current === 1 && r.address !== "")
      .map((r) => [r.token, r.address])
  );
  return detail.events.flatMap((e) => {
    const address =
      e.recipient_token === null ? undefined : known.get(e.recipient_token);
    return address !== undefined && isCountedOpen(e)
      ? [
          {
            address,
            at: e.at,
            class: e.class,
            id: e.id,
            message_token: e.message_token,
            reason: e.reason,
            recipient_token: e.recipient_token,
          },
        ]
      : [];
  });
};

/**
 * One email's rows, with the Gmail preload hints worked out against every email to its
 * current addresses. Its own opens come with its rows. A hint on one of them looks back
 * PRELOAD_WINDOW_MS for a Gmail open on another email to the same address, so only those
 * opens are read besides, and none when the email has no Gmail open to a known address.
 */
export const detailView = async (
  db: Db,
  token: string
): Promise<DetailView | null> => {
  if (!isToken(token)) {
    return null;
  }
  const detail = await messageDetail(db, token);
  if (!detail) {
    return null;
  }
  const own = ownOpens(detail);
  const window = hintWindow(own);
  const others = window ? await neighbourOpens(db, token, window) : [];
  return { detail, preloads: preloadHints([...own, ...others]) };
};

/** Everyone the listed emails went to, newest activity first. */
export const peopleView = async (db: Db): Promise<Person[]> => {
  const { opens, rows } = await activity(db);
  return peopleOf(rows, reopensByEmail(opens).bySet);
};

export interface PersonView {
  person: Person;
  /** Their emails, newest sent first. */
  emails: PersonEmail[];
}

/** Addresses are stored normalised (src/recipients.ts); one without "@" has no page. */
export const personView = async (
  db: Db,
  address: string
): Promise<PersonView | null> => {
  if (!address.includes("@")) {
    return null;
  }
  const { opens, rows } = await activity(db, normaliseAddress(address));
  const [first] = rows;
  if (!first) {
    return null;
  }
  const { bySet } = reopensByEmail(opens);
  const reopensOf = (token: string): Reopens => bySet.get(token) ?? NO_REOPENS;
  return {
    emails: rows.map((row) => personEmail(row, reopensOf(row.recipient_token))),
    person: personOf(first.address, rows, reopensOf),
  };
};
