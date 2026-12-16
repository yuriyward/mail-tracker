-- Indexes for the read-time rules (src/store.ts). D1 bills every row a query steps
-- over, so the reads that only need counted, non-repeat events of a token set, or the
-- message-level events from before 0002, walk just those rows. Raw events are unchanged.
CREATE INDEX events_counted ON events (recipient_token, kind, at)
  WHERE counted = 1 AND duplicate = 0;
CREATE INDEX events_message_level ON events (message_token, kind, at)
  WHERE recipient_token IS NULL;
