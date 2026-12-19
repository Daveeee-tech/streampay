import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { EventEmitter } from "node:events";
import type { DecodedEvent, Stream } from "./types.js";
import type { AuditCoverage, AuditCursor, AuditSourceEvent } from "./audit/audit-export.js";
import { EVENT_KEYS } from "./generated/events.js";
import { WebhookStore } from "./webhooks/store.js";
import type { SecretCipher } from "./webhooks/secrets.js";
import { OutboxStore, newOutboxEventFromDecoded } from "./outbox/store.js";
import { WasmPluginRegistry } from "./wasm/registry.js";
import { AnomalyStore } from "./anomaly/store.js";
import { AnalyticsStore, type AnalyticsOptions } from "./analytics/store.js";
import { ApiKeyStore } from "./apikeys/store.js";
import { RetentionManager, type RetentionConfig } from "./retention.js";
import { globalIndexerTracer, traceCorrelationRegistry } from "./telemetry.js";

export interface IngestSummary {
  /** Events handed to the store for this page. */
  seen: number;
  /** Events whose id was new (the outbox/webhook/projection work happened). */
  inserted: number;
  /** Events already journalled — a duplicate delivery, not an error. */
  duplicates: number;
  /** Projection writes suppressed because the row is already ahead. */
  projectionSkips: number;
}

export interface StreamStoreOptions {
  /**
   * Seals webhook signing secrets at rest. Unset keeps the historical
   * plaintext columns, so a deployment that has not provisioned
   * `WEBHOOK_SECRET_ENCRYPTION_KEY` still opens its existing database.
   */
  webhookCipher?: SecretCipher | null;
  /** Materialized analytics tuning; the views exist either way. */
  analytics?: AnalyticsOptions;
  /** Offchain data retention windows per data class (#807). */
  retention?: Partial<RetentionConfig>;
}

export class StreamStore extends EventEmitter {
  readonly db: Database.Database;
  readonly webhooks: WebhookStore;
  readonly outbox: OutboxStore;
  /** WASM plugin registry (#580): content-addressed plugins + per-tenant approvals. */
  readonly wasm: WasmPluginRegistry;
  readonly anomaly: AnomalyStore;
  readonly analytics: AnalyticsStore;
  /** Scoped API keys, usage metering and audit log (issue #811). */
  readonly apiKeys: ApiKeyStore;
  /** Offchain data retention, redaction, and erasure manager (#807). */
  readonly retention: RetentionManager;

  constructor(path: string, options: StreamStoreOptions = {}) {
    super();
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS streams (
        stream_id TEXT PRIMARY KEY, sender TEXT, recipient TEXT, token TEXT,
        deposit TEXT, withdrawn TEXT NOT NULL DEFAULT '0', start_time TEXT,
        end_time TEXT, cancelable INTEGER, status TEXT NOT NULL DEFAULT 'active',
        cancelled_by TEXT, recipient_amount TEXT, sender_amount TEXT,
        refund_target TEXT,
        last_ledger INTEGER NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS streams_sender ON streams(sender, stream_id);
      CREATE INDEX IF NOT EXISTS streams_recipient ON streams(recipient, stream_id);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, stream_id TEXT, name TEXT NOT NULL,
        ledger INTEGER NOT NULL, ledger_closed_at TEXT NOT NULL,
        tx_hash TEXT, trace_id TEXT, span_id TEXT, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_stream ON events(stream_id, ledger);
      CREATE INDEX IF NOT EXISTS events_ledger_id ON events(ledger, id);
      CREATE INDEX IF NOT EXISTS events_name_ledger ON events(name, ledger, id);
      CREATE TABLE IF NOT EXISTS indexer_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    try {
      this.db.exec("ALTER TABLE events ADD COLUMN tx_hash TEXT;");
    } catch {}
    try {
      this.db.exec("ALTER TABLE events ADD COLUMN trace_id TEXT;");
    } catch {}
    try {
      this.db.exec("ALTER TABLE events ADD COLUMN span_id TEXT;");
    } catch {}
    // Audit export (#803): the emitting contract, so a record can be tied to
    // the core vs admin contract offline. Rows journalled before this column
    // keep NULL and the export manifest says so, rather than guessing.
    try {
      this.db.exec("ALTER TABLE events ADD COLUMN contract_id TEXT;");
    } catch {}
    // Refund routing (#204): the address the unstreamed remainder is paid to,
    // when it is not the stream's sender. A database created before this column
    // gets it added on open; `NULL` means "unrouted — the sender is paid".
    try {
      this.db.exec("ALTER TABLE streams ADD COLUMN refund_target TEXT;");
    } catch {}
    this.webhooks = new WebhookStore(this.db, { cipher: options.webhookCipher ?? null });
    this.outbox = new OutboxStore(this.db);
    this.wasm = new WasmPluginRegistry(this.db);
    this.anomaly = new AnomalyStore(this.db);
    this.analytics = new AnalyticsStore(this.db, this.outbox, options.analytics ?? {});
    this.apiKeys = new ApiKeyStore(this.db);
    this.retention = new RetentionManager(this.db, options.retention ?? {});
    this.allowNullStreamId();
  }

  /**
   * `stream_id` is nullable in the four event journals. The registry declares a
   * stream for only part of its events, and an event without one now carries
   * `null` rather than a value lifted from its first positional topic. SQLite
   * cannot drop a NOT NULL constraint in place, so a database built before this
   * change is rebuilt table-by-table — definition, rows and indexes included.
   * A fresh database already matches and skips the work.
   */
  private allowNullStreamId(): void {
    for (const table of ["events", "outbox_events", "webhook_deliveries", "webhook_dead_letter"]) {
      // Table names are this list's own constants, never caller input.
      const columns = this.db.pragma(`table_info(${table})`) as Array<{ name: string; notnull: number }>;
      const column = columns.find((c) => c.name === "stream_id");
      if (!column?.notnull) continue;

      const { sql: recorded } = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table) as { sql: string };
      const indexes = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
        .all(table) as Array<{ sql: string }>;
      const temporary = `${table}_allow_null_stream_id`;

      this.db.transaction(() => {
        this.db.exec(`ALTER TABLE ${table} RENAME TO ${temporary}`);
        this.db.exec(recorded.replace(/stream_id\s+TEXT\s+NOT NULL/i, "stream_id TEXT"));
        this.db.exec(`INSERT INTO ${table} SELECT * FROM ${temporary}`);
        this.db.exec(`DROP TABLE ${temporary}`);
        for (const index of indexes) this.db.exec(index.sql);
      })();
    }
  }

  close(): void { this.db.close(); }
  getState(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM indexer_state WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }
  setState(key: string, value: string): void {
    this.db.prepare("INSERT INTO indexer_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
  }

  /**
   * Certify governance coverage for a ledger window the ingest pipeline
   * proved complete while subscribed to the governance event names (#803
   * review). This is the ONLY way the governance-ingestion start is
   * recorded: individual event ingest must never certify it, or
   * backfilling a single old stream event would suppress the
   * governance-missing warning for a range whose governance events were
   * never fetched. Likewise a configured start ledger on an empty journal
   * certifies nothing until a window actually completes.
   *
   * Coverage is one contiguous certified segment
   * `[governance_ingestion_start_ledger, governance_coverage_through_ledger]`.
   * A window that overlaps or abuts the segment extends it (a verified
   * backfill that reaches the segment start genuinely moves the start
   * earlier). A disjoint earlier window does not move the start — the gap
   * between it and the segment is still uncertified. A disjoint later
   * window (resume position jumped) replaces the segment, so the manifest
   * warns for the uncertified gap instead of certifying across it.
   */
  noteGovernanceWindowComplete(fromLedger: number, throughLedger: number): void {
    if (!Number.isInteger(fromLedger) || !Number.isInteger(throughLedger)) return;
    if (fromLedger < 0 || throughLedger < fromLedger) return;
    const startRaw = this.getState("governance_ingestion_start_ledger");
    const throughRaw = this.getState("governance_coverage_through_ledger");
    const start = startRaw === undefined ? undefined : Number(startRaw);
    const through = throughRaw === undefined ? undefined : Number(throughRaw);
    // A start recorded without a certified-through (written by the earlier
    // per-event recording) certifies nothing; start a fresh segment.
    if (start === undefined || through === undefined || !Number.isInteger(start) || !Number.isInteger(through)) {
      this.setState("governance_ingestion_start_ledger", String(fromLedger));
      this.setState("governance_coverage_through_ledger", String(throughLedger));
      return;
    }
    if (fromLedger <= through + 1 && throughLedger >= start - 1) {
      // Overlapping/abutting: extend the contiguous segment.
      if (fromLedger < start) this.setState("governance_ingestion_start_ledger", String(fromLedger));
      if (throughLedger > through) this.setState("governance_coverage_through_ledger", String(throughLedger));
      return;
    }
    if (fromLedger > through + 1) {
      // Gap after the certified segment: certify only the new segment.
      this.setState("governance_ingestion_start_ledger", String(fromLedger));
      this.setState("governance_coverage_through_ledger", String(throughLedger));
    }
    // Disjoint earlier window: leave the segment (and its warning) alone.
  }

  ingest(event: DecodedEvent): void {
    const outcome = this.db.transaction(() =>
      this.ingestWithinTransaction(event, event.pagingToken, "ingest"),
    )();
    // #225: `/events/stream` (SSE) listeners are notified only after the write has
    // committed, so a listener that reads back through the store sees this event,
    // and a throwing listener cannot roll the ingestion transaction back.
    if (!outcome.duplicate) this.emit("event", event, this.streamForEvent(event));
  }

  /**
   * Commits one page of events inside a single transaction, so the event
   * journal, the outbox intents and the stream projections either all exist or
   * none do — the invariant the parallel ingester relies on when it replays a
   * window after a crash.
   */
  ingestPage(events: DecodedEvent[], cursor: string | undefined, latestLedger: number): IngestSummary {
    const summary: IngestSummary = { seen: events.length, inserted: 0, duplicates: 0, projectionSkips: 0 };
    const journalled: DecodedEvent[] = [];
    this.db.transaction(() => {
      for (const event of events) {
        const outcome = this.ingestWithinTransaction(event, cursor ?? event.pagingToken, "ingest");
        if (outcome.duplicate) summary.duplicates += 1;
        else {
          summary.inserted += 1;
          journalled.push(event);
          if (outcome.projectionSkipped) summary.projectionSkips += 1;
        }
      }
      if (cursor) this.setState("cursor", cursor);
      this.setState("lastLedger", String(latestLedger));
    })();
    // Same rule as `ingest`: one notification per newly journalled event, after the
    // page transaction has committed. A replayed page reports duplicates and stays
    // silent, so an SSE client cannot see the same event twice from a window retry.
    for (const event of journalled) this.emit("event", event, this.streamForEvent(event));
    return summary;
  }

  /**
   * Projects one event onto `streams` without the live-ingest side effects:
   * no outbox intent and no webhook delivery are enqueued. Used by the replay
   * engine (#584), which rebuilds state from the journal and must never emit a
   * second notification for an event that was already delivered once.
   *
   * The event row is still journalled, so replay stays idempotent (a repeated
   * range reports duplicates) and the projection keeps its monotonic guard.
   */
  projectEvent(event: DecodedEvent): { duplicate: boolean; projectionSkipped: boolean } {
    return this.db.transaction(() => this.ingestWithinTransaction(event, event.pagingToken, "project"))();
  }

  /**
   * Replaces one stream row with a journal-derived fold (#583). The same
   * monotonic guard as ingestion applies, so a fold of the whole journal can
   * only move the projection forward to the state the journal implies.
   * Returns false when the row was already ahead of the fold.
   */
  replaceProjection(stream: Stream): boolean {
    const row = {
      stream_id: stream.streamId,
      sender: stream.sender ?? null,
      recipient: stream.recipient ?? null,
      token: stream.token ?? null,
      deposit: stream.deposit ?? null,
      withdrawn: stream.withdrawn ?? "0",
      start_time: stream.startTime ?? null,
      end_time: stream.endTime ?? null,
      cancelable: stream.cancelable === null || stream.cancelable === undefined ? null : Number(stream.cancelable),
      status: stream.status,
      cancelled_by: stream.cancelled_by ?? null,
      recipient_amount: stream.recipient_amount ?? null,
      sender_amount: stream.sender_amount ?? null,
      refund_target: stream.refund_target ?? null,
      last_ledger: stream.lastLedger,
      updated_at: stream.updatedAt,
    };
    const res = this.db.prepare(`INSERT INTO streams(stream_id,sender,recipient,token,deposit,withdrawn,start_time,end_time,cancelable,status,cancelled_by,recipient_amount,sender_amount,refund_target,last_ledger,updated_at)
      VALUES(@stream_id,@sender,@recipient,@token,@deposit,@withdrawn,@start_time,@end_time,@cancelable,@status,@cancelled_by,@recipient_amount,@sender_amount,@refund_target,@last_ledger,@updated_at)
      ON CONFLICT(stream_id) DO UPDATE SET sender=excluded.sender, recipient=excluded.recipient, token=excluded.token,
      deposit=excluded.deposit, withdrawn=excluded.withdrawn, start_time=excluded.start_time, end_time=excluded.end_time,
      cancelable=excluded.cancelable, status=excluded.status, cancelled_by=excluded.cancelled_by,
      recipient_amount=excluded.recipient_amount, sender_amount=excluded.sender_amount, refund_target=excluded.refund_target,
      last_ledger=excluded.last_ledger, updated_at=excluded.updated_at
      WHERE excluded.last_ledger >= streams.last_ledger`).run(row);
    return res.changes > 0;
  }

  /** The stream row an event concerns; `undefined` for stream-less events. */
  private streamForEvent(event: DecodedEvent): Stream | undefined {
    return event.streamId === null ? undefined : this.getStream(event.streamId);
  }

  private ingestWithinTransaction(
    event: DecodedEvent,
    ledgerCursor: string,
    mode: "ingest" | "project",
  ): { duplicate: boolean; projectionSkipped: boolean } {
    // A stream-less event has no `stream.id` to report; the attribute is
    // omitted rather than filled with a placeholder.
    const streamAttributes: Record<string, string | number> = {
      "event.name": event.name,
      "ledger.sequence": event.ledger,
      "soroban.tx_hash": event.txHash || "unknown",
    };
    if (event.streamId !== null) streamAttributes["stream.id"] = event.streamId;

    const ingestSpan = globalIndexerTracer.startSpan("indexer.ingest_event", {
      kind: "CONSUMER",
      attributes: streamAttributes,
    });

    // Check correlation registry for the asynchronous event seam (linking originating claim trace)
    const linkedContext =
      event.linkedSpanContext ||
      (event.txHash ? traceCorrelationRegistry.get(event.txHash) : null) ||
      traceCorrelationRegistry.getByStream(event.streamId);

    if (linkedContext) {
      ingestSpan.addLink({
        context: linkedContext,
        attributes: {
          "link.relationship": "ledger_event_continuation",
          "event.name": event.name,
          "ledger.sequence": event.ledger,
          "soroban.tx_hash": event.txHash || "unknown",
        },
      });
    }

    event.traceId = ingestSpan.context.traceId;
    event.spanId = ingestSpan.context.spanId;

    try {
      const dbSpan = globalIndexerTracer.startSpan("indexer.db_write", {
        parent: ingestSpan,
        kind: "INTERNAL",
        attributes: {
          "db.system": "sqlite",
          ...streamAttributes,
        },
      });

      const inserted = this.db.prepare(`INSERT OR IGNORE INTO events
        (id, stream_id, name, ledger, ledger_closed_at, tx_hash, trace_id, span_id, contract_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          event.id,
          event.streamId,
          event.name,
          event.ledger,
          event.ledgerClosedAt,
          event.txHash ?? null,
          event.traceId ?? null,
          event.spanId ?? null,
          event.contractId ?? null,
          JSON.stringify(event.data, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)
        );

      if (inserted.changes === 0) {
        dbSpan.end();
        ingestSpan.setStatus("OK");
        ingestSpan.end();
        return { duplicate: true, projectionSkipped: false };
      }

      // A replay projects only: an event already dispatched once must not be
      // queued a second time.
      if (mode === "ingest") {
        // Transactional outbox: the delivery-intent journal is committed in the
        // same transaction as the event row, so intents can never be lost.
        // Deliberately NOT wrapped in try/catch — any failure must roll back the
        // whole ingestion transaction.
        this.outbox.enqueueWithinTransaction(newOutboxEventFromDecoded(event, ledgerCursor));

        // Queue webhook deliveries for subscribers
        try {
          this.webhooks.queueDeliveriesForEvent({
            id: event.id,
            name: event.name,
            streamId: event.streamId,
            ledgerClosedAt: event.ledgerClosedAt,
            data: event.data as Record<string, unknown>,
          });
        } catch (err) {
          console.error("Failed to queue webhook delivery for event:", err);
        }
      }

      const d = event.data;
      // The projection is keyed by stream id, so it runs only for the events the
      // registry says are about a stream. A stream-less event is journalled,
      // retracted-safe, dispatched to subscribers by name — and touches no
      // `streams` row, because it has no stream to touch.
      if (event.streamId === null) {
        dbSpan.setStatus("OK");
        dbSpan.end();
        ingestSpan.setStatus("OK");
        return { duplicate: false, projectionSkipped: true };
      }
      const existing = this.db.prepare("SELECT * FROM streams WHERE stream_id = ?").get(event.streamId) as Record<string, unknown> | undefined;
      const get = (key: string): string | null => d[key] === undefined || d[key] === null ? null : String(d[key]);
      const patch: Partial<Stream & { cancelled_by?: string | null; recipient_amount?: string | null; sender_amount?: string | null }> = {
        lastLedger: event.ledger,
        updatedAt: event.ledgerClosedAt,
      };

      switch (event.name) {
        // Registry-known event keys (schemas/events/registry.json), via the
        // generated table so a renamed key fails typecheck here.
        case EVENT_KEYS.StreamCreated:
          Object.assign(patch, {
            sender: get("sender"),
            recipient: get("recipient"),
            token: get("token"),
            deposit: get("deposit"),
            startTime: get("start_time"),
            endTime: get("end_time"),
            cancelable: Boolean(d.cancelable),
            status: "active",
            withdrawn: "0",
          });
          break;
        case EVENT_KEYS.Withdrawn:
          patch.withdrawn = get("withdrawn_total") ?? (existing?.withdrawn as string | undefined) ?? "0";
          break;
        case EVENT_KEYS.StreamToppedUp:
          patch.deposit = get("new_deposit") ?? (existing?.deposit as string | undefined) ?? null;
          break;
        case EVENT_KEYS.StreamCancelled: {
          patch.status = "cancelled";
          patch.cancelled_by = get("cancelled_by") ?? (existing?.cancelled_by as string | undefined) ?? null;
          patch.recipient_amount = get("recipient_amount") ?? (existing?.recipient_amount as string | undefined) ?? null;
          patch.sender_amount = get("sender_amount") ?? (existing?.sender_amount as string | undefined) ?? null;
          if (patch.recipient_amount) {
            const prevWithdrawn = BigInt((existing?.withdrawn as string) ?? "0");
            patch.withdrawn = (prevWithdrawn + BigInt(patch.recipient_amount)).toString();
          }
          break;
        }
        case "stream_paused": patch.status = "paused"; break;
        case "stream_resumed": patch.status = "active"; break;
        // Refund routing changes only where the unstreamed remainder is paid.
        // Accrual, the recipient and the sender role are untouched, so nothing
        // else in the row is patched — and the routing is not a discoverable
        // role, so it never enters `listAddress`.
        case "stream_refund_target_changed":
          patch.refund_target = get("new_target");
          break;
        // The event is still journalled; only the projection ignores it.
        default:
          dbSpan.setStatus("OK");
          dbSpan.end();
          ingestSpan.setStatus("OK");
          return { duplicate: false, projectionSkipped: false };
      }

      const current = existing ?? {};
      const row = {
        stream_id: event.streamId,
        sender: patch.sender ?? current.sender ?? null,
        recipient: patch.recipient ?? current.recipient ?? null,
        token: patch.token ?? current.token ?? null,
        deposit: patch.deposit ?? current.deposit ?? null,
        withdrawn: patch.withdrawn ?? current.withdrawn ?? "0",
        start_time: patch.startTime ?? current.start_time ?? null,
        end_time: patch.endTime ?? current.end_time ?? null,
        cancelable: patch.cancelable === undefined ? current.cancelable ?? null : Number(patch.cancelable),
        status: patch.status ?? current.status ?? "active",
        cancelled_by: patch.cancelled_by ?? current.cancelled_by ?? null,
        recipient_amount: patch.recipient_amount ?? current.recipient_amount ?? null,
        sender_amount: patch.sender_amount ?? current.sender_amount ?? null,
        refund_target: patch.refund_target ?? current.refund_target ?? null,
        last_ledger: event.ledger,
        updated_at: event.ledgerClosedAt,
      };

      // Monotonic projection: `WHERE excluded.last_ledger >= streams.last_ledger`
      // makes the upsert a no-op for an event older than the state already
      // committed for this stream, so an out-of-order or late delivery can never
      // rewind status/deposit/withdrawn. Events in the same ledger as the
      // current state still apply (>=), because one ledger can hold several
      // events for one stream and they must land in order within it.
      const upsert = this.db.prepare(`INSERT INTO streams(stream_id,sender,recipient,token,deposit,withdrawn,start_time,end_time,cancelable,status,cancelled_by,recipient_amount,sender_amount,refund_target,last_ledger,updated_at)
        VALUES(@stream_id,@sender,@recipient,@token,@deposit,@withdrawn,@start_time,@end_time,@cancelable,@status,@cancelled_by,@recipient_amount,@sender_amount,@refund_target,@last_ledger,@updated_at)
        ON CONFLICT(stream_id) DO UPDATE SET sender=excluded.sender, recipient=excluded.recipient, token=excluded.token,
        deposit=excluded.deposit, withdrawn=excluded.withdrawn, start_time=excluded.start_time, end_time=excluded.end_time,
        cancelable=excluded.cancelable, status=excluded.status, cancelled_by=excluded.cancelled_by,
        recipient_amount=excluded.recipient_amount, sender_amount=excluded.sender_amount, refund_target=excluded.refund_target,
        last_ledger=excluded.last_ledger, updated_at=excluded.updated_at
        WHERE excluded.last_ledger >= streams.last_ledger`).run(row);

      dbSpan.setStatus("OK");
      dbSpan.end();
      ingestSpan.setStatus("OK");
      return { duplicate: false, projectionSkipped: upsert.changes === 0 };
    } catch (err) {
      ingestSpan.recordException(err);
      ingestSpan.setStatus("ERROR", String(err));
      throw err;
    } finally {
      ingestSpan.end();
    }
  }

  /**
   * Highest ledger already projected per stream. The ingester seeds its
   * in-memory sequencer with this after a restart so "late event" is measured
   * against durable truth, not against an empty map.
   */
  maxLedgerByStream(): Map<string, number> {
    const rows = this.db.prepare("SELECT stream_id, last_ledger FROM streams").all() as Array<{ stream_id: string; last_ledger: number }>;
    return new Map(rows.map((row) => [row.stream_id, Number(row.last_ledger)]));
  }

  getStream(id: string): Stream | undefined {
    const row = this.db.prepare("SELECT * FROM streams WHERE stream_id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.toStream(row) : undefined;
  }

  listAddress(address: string): Stream[] {
    return (this.db.prepare("SELECT * FROM streams WHERE sender = ? OR recipient = ? ORDER BY CAST(stream_id AS INTEGER) DESC").all(address, address) as Record<string, unknown>[]).map((row) => this.toStream(row));
  }
  listAllStreams(): Stream[] {
    return (this.db.prepare("SELECT * FROM streams ORDER BY CAST(stream_id AS INTEGER) ASC").all() as Record<string, unknown>[]).map((row) => this.toStream(row));
  }

  listStreamsByRecipient(recipient: string): Stream[] {
    return (this.db.prepare("SELECT * FROM streams WHERE recipient = ? ORDER BY CAST(stream_id AS INTEGER) ASC").all(recipient) as Record<string, unknown>[]).map((row) => this.toStream(row));
  }

  getStreamHistory(streamId: string): Array<{ id: string; stream_id: string; event_type: string; ledger: number; ledger_closed_at: string; tx_hash?: string | null; trace_id?: string | null; span_id?: string | null; payload: unknown }> {
    return (this.db.prepare("SELECT id, stream_id, name as event_type, ledger, ledger_closed_at, tx_hash, trace_id, span_id, payload FROM events WHERE stream_id = ? ORDER BY ledger ASC, id ASC").all(streamId) as Array<{ id: string; stream_id: string; event_type: string; ledger: number; ledger_closed_at: string; tx_hash: string | null; trace_id: string | null; span_id: string | null; payload: string }>).map((row) => {
      let parsed = row.payload;
      try { parsed = JSON.parse(row.payload); } catch {}
      return { ...row, payload: parsed };
    });
  }

  /**
   * Journal rows for one stream at or below `asOfLedger`, in journal order
   * (#577). The `(stream_id, ledger)` index bounds the read to the stream's
   * own history — an as-of query never rescans the chain or the whole
   * journal. Same row shape as `getStreamHistory`.
   */
  getStreamEventsUpTo(streamId: string, asOfLedger: number): Array<{ id: string; stream_id: string; event_type: string; ledger: number; ledger_closed_at: string; tx_hash?: string | null; trace_id?: string | null; span_id?: string | null; payload: unknown }> {
    return (this.db.prepare("SELECT id, stream_id, name as event_type, ledger, ledger_closed_at, tx_hash, trace_id, span_id, payload FROM events WHERE stream_id = ? AND ledger <= ? ORDER BY ledger ASC, id ASC").all(streamId, asOfLedger) as Array<{ id: string; stream_id: string; event_type: string; ledger: number; ledger_closed_at: string; tx_hash: string | null; trace_id: string | null; span_id: string | null; payload: string }>).map((row) => {
      let parsed = row.payload;
      try { parsed = JSON.parse(row.payload); } catch {}
      return { ...row, payload: parsed };
    });
  }

  /** First ledger present in the journal, or `undefined` when it is empty. */
  journalFloorLedger(): number | undefined {
    const row = this.db.prepare("SELECT MIN(ledger) AS min_ledger FROM events").get() as { min_ledger: number | null };
    return row.min_ledger === null ? undefined : Number(row.min_ledger);
  }

  /**
   * One page of the journal for the audit export (#803), in the export's
   * deterministic order (ledger, event id). `cursor` resumes strictly after
   * the last record of the previous page, so a very large range exports in
   * bounded pages without re-reading or skipping rows. Fetches one row past
   * the page so `hasMore` is exact, never guessed from the page size.
   */
  auditEventsPage(
    fromLedger: number,
    toLedger: number,
    limit: number,
    cursor?: AuditCursor,
  ): { events: AuditSourceEvent[]; hasMore: boolean } {
    const rows = this.db
      .prepare(
        `SELECT id, name, ledger, ledger_closed_at, tx_hash, contract_id, stream_id, payload FROM events
         WHERE ledger >= ? AND ledger <= ?
           AND (? IS NULL OR ledger > ? OR (ledger = ? AND id > ?))
         ORDER BY ledger ASC, id ASC LIMIT ?`,
      )
      .all(
        fromLedger,
        toLedger,
        cursor ? cursor.afterLedger : null,
        cursor?.afterLedger ?? 0,
        cursor?.afterLedger ?? 0,
        cursor?.afterId ?? "",
        limit + 1,
      ) as Array<{
      id: string;
      name: string;
      ledger: number;
      ledger_closed_at: string;
      tx_hash: string | null;
      contract_id: string | null;
      stream_id: string | null;
      payload: string;
    }>;
    const hasMore = rows.length > limit;
    return {
      hasMore,
      events: rows.slice(0, limit).map((row) => {
        let data: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.payload);
          if (parsed !== null && typeof parsed === "object") data = parsed as Record<string, unknown>;
        } catch {}
        return {
          id: row.id,
          name: row.name,
          ledger: Number(row.ledger),
          ledgerClosedAt: row.ledger_closed_at,
          txHash: row.tx_hash,
          contractId: row.contract_id,
          streamId: row.stream_id,
          data,
        };
      }),
    };
  }

  /** Journal rows in a ledger range — the count an export must reconcile to. */
  auditEventCount(fromLedger: number, toLedger: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE ledger >= ? AND ledger <= ?")
      .get(fromLedger, toLedger) as { n: number };
    return Number(row.n);
  }

  /**
   * What the indexer can certify about its own coverage, for the audit
   * manifest (#803): the journal floor, the certified complete-history start
   * the analytics layer records, and the ingester's indexed-through ledger.
   * Warnings are derived from these in the exporter, not here.
   */
  auditCoverage(): Omit<AuditCoverage, "warnings"> {
    const stateInt = (key: string): number | null => {
      const raw = this.getState(key);
      if (raw === undefined) return null;
      const value = Number(raw);
      return Number.isInteger(value) && value >= 0 ? value : null;
    };
    return {
      journalFloorLedger: this.journalFloorLedger() ?? null,
      completeHistoryStartLedger: stateInt("complete_event_history_start_ledger"),
      indexedThroughLedger: stateInt("lastLedger"),
      // Only a window-certified segment counts; a lone start value with no
      // certified-through ledger is not evidence of coverage.
      governanceIngestionStartLedger:
        stateInt("governance_coverage_through_ledger") === null
          ? null
          : stateInt("governance_ingestion_start_ledger"),
    };
  }

  getEventsAfter(
    lastEventId: string,
    address?: string,
    streamId?: string
  ): Array<{
    id: string;
    streamId: string;
    name: string;
    ledger: number;
    ledgerClosedAt: string;
    payload: Record<string, unknown>;
    stream?: Stream;
  }> {
    const target = this.db.prepare("SELECT rowid FROM events WHERE id = ?").get(lastEventId) as { rowid: number } | undefined;
    if (!target) return [];

    let query = "SELECT id, stream_id, name, ledger, ledger_closed_at, payload FROM events WHERE rowid > ?";
    const params: (string | number)[] = [target.rowid];

    if (streamId) {
      query += " AND stream_id = ?";
      params.push(streamId);
    }

    query += " ORDER BY rowid ASC LIMIT 250";

    const rows = this.db.prepare(query).all(...params) as Array<{
      id: string;
      stream_id: string;
      name: string;
      ledger: number;
      ledger_closed_at: string;
      payload: string;
    }>;

    const results: Array<{
      id: string;
      streamId: string;
      name: string;
      ledger: number;
      ledgerClosedAt: string;
      payload: Record<string, unknown>;
      stream?: Stream;
    }> = [];

    for (const r of rows) {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(r.payload); } catch {}
      const st = this.getStream(r.stream_id);
      if (address && st && st.sender !== address && st.recipient !== address) {
        continue;
      }
      results.push({
        id: r.id,
        streamId: r.stream_id,
        name: r.name,
        ledger: r.ledger,
        ledgerClosedAt: r.ledger_closed_at,
        payload: parsed,
        stream: st,
      });
    }

    return results;
  }

  /**
   * The event journal inside a ledger range, oldest first, in the shape the
   * anomaly rules read. Replay and hydration both go through here, so a cited
   * range is verified against the same rows that produced the alert — including
   * the `rowid` tiebreak, which makes the order total even when several events
   * share a ledger.
   */
  eventsForAnomaly(
    fromLedger: number,
    toLedger: number,
    limit: number
  ): { events: Array<{ id: string; name: string; ledger: number; ledgerClosedAt: string; streamId: string | null; data: Record<string, unknown> }>; truncated: boolean } {
    const rows = this.db
      .prepare(
        `SELECT id, name, ledger, ledger_closed_at, stream_id, payload FROM events
         WHERE ledger >= ? AND ledger <= ? ORDER BY ledger ASC, rowid ASC LIMIT ?`
      )
      .all(fromLedger, toLedger, limit) as Array<{
      id: string;
      name: string;
      ledger: number;
      ledger_closed_at: string;
      stream_id: string | null;
      payload: string;
    }>;

    const truncated = rows.length === limit;
    return {
      events: rows.slice(0, truncated ? limit - 1 : limit).map((row) => {
        let data: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.payload);
          if (parsed !== null && typeof parsed === "object") data = parsed as Record<string, unknown>;
        } catch {}
        return {
          id: row.id,
          name: row.name,
          ledger: Number(row.ledger),
          ledgerClosedAt: row.ledger_closed_at,
          streamId: row.stream_id,
          data,
        };
      }),
      truncated,
    };
  }

  private toStream(row: Record<string, unknown>): Stream {
    return {
      id: String(row.stream_id),
      streamId: String(row.stream_id),
      sender: row.sender as string | null,
      recipient: row.recipient as string | null,
      token: row.token as string | null,
      deposit: row.deposit as string | null,
      withdrawn: String(row.withdrawn),
      startTime: row.start_time as string | null,
      endTime: row.end_time as string | null,
      cancelable: row.cancelable === null ? null : Boolean(row.cancelable),
      status: String(row.status),
      cancelled_by: (row.cancelled_by as string | null) ?? undefined,
      recipient_amount: (row.recipient_amount as string | null) ?? undefined,
      sender_amount: (row.sender_amount as string | null) ?? undefined,
      // null == unrouted: the cancel refund goes to the sender.
      refund_target: (row.refund_target as string | null) ?? undefined,
      lastLedger: Number(row.last_ledger),
      updatedAt: String(row.updated_at),
    };
  }
}
