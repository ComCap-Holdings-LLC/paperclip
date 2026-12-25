import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import {
  MIGRATION_NO_TRANSACTION_MARKER,
  NO_TRANSACTION_MIGRATION_LOCK_KEY,
  acquireNoTransactionMigrationLock,
  assertHoldsNoTransactionMigrationLock,
  recordMigrationHistoryEntry,
  applyPendingMigrations,
  assertConcurrentIndexesValid,
  inspectMigrations,
  migrationRequiresNoTransaction,
} from "./client.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const d = support.supported ? describe : describe.skip;

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const INDEX_MIGRATION = "0222_wakeup_storm_indexes.sql";
const EXPECTED_INDEXES = {
  agent_wakeup_requests_company_live_status_idx:
    /ON public\.agent_wakeup_requests USING btree \(company_id, status, agent_id\) WHERE \(status = ANY \(ARRAY\['queued'::text, 'deferred_issue_execution'::text, 'claimed'::text\]\)\)/,
  cost_events_company_issue_idx: /ON public\.cost_events USING btree \(company_id, issue_id\)$/,
  heartbeat_runs_wakeup_request_id_idx: /ON public\.heartbeat_runs USING btree \(wakeup_request_id\)$/,
} as const;

async function readMigration(name: string) {
  return readFile(fileURLToPath(new URL(`./migrations/${name}`, import.meta.url)), "utf8");
}

async function indexState(sql: postgres.Sql) {
  const rows = await sql<{ name: string; valid: boolean; def: string }[]>`
    SELECT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(c.oid) AS def
      FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE c.relname IN ${sql(Object.keys(EXPECTED_INDEXES))}
  `;
  return new Map(rows.map((row) => [row.name, row]));
}

describe("migrationRequiresNoTransaction", () => {
  it("is true only when the marker is the first non-empty line", () => {
    expect(migrationRequiresNoTransaction(`${MIGRATION_NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY x ON y (z);`)).toBe(true);
    expect(migrationRequiresNoTransaction(`\n  ${MIGRATION_NO_TRANSACTION_MARKER}\n`)).toBe(true);
    expect(migrationRequiresNoTransaction(`CREATE TABLE t (id int);\n${MIGRATION_NO_TRANSACTION_MARKER}`)).toBe(false);
    expect(migrationRequiresNoTransaction("CREATE INDEX x ON y (z);")).toBe(false);
  });

  it("marks the wakeup storm index migration, whose statements are all CONCURRENTLY IF NOT EXISTS", async () => {
    const content = await readMigration(INDEX_MIGRATION);
    expect(migrationRequiresNoTransaction(content)).toBe(true);
    const statements = content
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^\s*--.*$/gm, "").trim())
      .filter(Boolean);
    expect(statements).toHaveLength(3);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS "/);
    }
  });
});

d("wakeup storm index migration (0222)", () => {
  it("bootstraps an empty database through the no-transaction migration and builds valid indexes", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("wakeup-storm-idx-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await sql.end(); });

    expect((await inspectMigrations(dbh.connectionString)).status).toBe("upToDate");
    const state = await indexState(sql);
    for (const [name, pattern] of Object.entries(EXPECTED_INDEXES)) {
      expect(state.get(name)?.valid, name).toBe(true);
      expect(state.get(name)?.def, name).toMatch(pattern);
    }

    await sql.unsafe("SET enable_seqscan = off");
    const plan = await sql.unsafe(
      "EXPLAIN SELECT id FROM heartbeat_runs WHERE wakeup_request_id = '00000000-0000-0000-0000-000000000001'",
    );
    expect(plan.map((row) => Object.values(row)[0]).join("\n")).toContain("heartbeat_runs_wakeup_request_id_idx");
  }, 240_000);

  it("applies outside a transaction on an existing database and rebuilds an INVALID leftover index", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("wakeup-storm-idx-reapply-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await sql.end(); });

    // Simulate a database migrated up to 0221: the 0222 history row is gone,
    // one index was never built, and one is left INVALID by an interrupted
    // CONCURRENTLY build. The hand-made live-status index stays, as on
    // paperclip-eu, and must be kept as is.
    const hash = createHash("sha256").update(await readMigration(INDEX_MIGRATION)).digest("hex");
    const deleted = await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash} RETURNING id`;
    expect(deleted).toHaveLength(1);
    await sql.unsafe('DROP INDEX "heartbeat_runs_wakeup_request_id_idx"');
    await sql.unsafe(`
      UPDATE pg_index SET indisvalid = false
       WHERE indexrelid = 'public.cost_events_company_issue_idx'::regclass
    `);
    const liveStatusOid = (await sql`SELECT 'public.agent_wakeup_requests_company_live_status_idx'::regclass::oid AS oid`)[0]?.oid;
    const pending = await inspectMigrations(dbh.connectionString);
    expect(pending.status === "needsMigrations" ? pending.pendingMigrations : []).toEqual([INDEX_MIGRATION]);

    await applyPendingMigrations(dbh.connectionString);

    expect((await inspectMigrations(dbh.connectionString)).status).toBe("upToDate");
    const state = await indexState(sql);
    for (const name of Object.keys(EXPECTED_INDEXES)) {
      expect(state.get(name)?.valid, name).toBe(true);
    }
    const liveStatusOidAfter = (await sql`SELECT 'public.agent_wakeup_requests_company_live_status_idx'::regclass::oid AS oid`)[0]?.oid;
    expect(liveStatusOidAfter).toBe(liveStatusOid);

    // Re-running the statements is a no-op.
    for (const statement of (await readMigration(INDEX_MIGRATION)).split("--> statement-breakpoint")) {
      if (statement.trim()) await sql.unsafe(statement);
    }
  }, 240_000);
  it("refuses to journal a CONCURRENTLY migration whose index is INVALID or missing", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("wakeup-storm-idx-assert-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await sql.end(); });
    const content = await readMigration(INDEX_MIGRATION);

    // All three indexes valid after a normal migrate: passes.
    await expect(assertConcurrentIndexesValid(sql, content)).resolves.toBeUndefined();

    // An INVALID index left by a failed build in another backend (not building): throws.
    await sql.unsafe(`
      UPDATE pg_index SET indisvalid = false
       WHERE indexrelid = 'public.cost_events_company_issue_idx'::regclass
    `);
    await expect(assertConcurrentIndexesValid(sql, content, { timeoutMs: 1000, pollMs: 50 })).rejects.toThrow(/INVALID/);

    // A missing index: throws.
    await sql.unsafe('DROP INDEX "cost_events_company_issue_idx"');
    await expect(assertConcurrentIndexesValid(sql, content, { timeoutMs: 1000, pollMs: 50 })).rejects.toThrow(/missing/);
  }, 240_000);
  it("serializes no-transaction migrations behind a session advisory lock", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("wakeup-storm-idx-lock-");
    cleanups.push(() => dbh.cleanup());
    const holder = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    const waiter = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await holder.end(); await waiter.end(); });

    await expect(assertHoldsNoTransactionMigrationLock(holder)).rejects.toThrow(/Lost/);
    await acquireNoTransactionMigrationLock(holder);
    await expect(assertHoldsNoTransactionMigrationLock(holder)).resolves.toBeUndefined();
    await expect(assertHoldsNoTransactionMigrationLock(waiter)).rejects.toThrow(/Lost/);
    // A second migrator cannot take it while the first holds it.
    await expect(acquireNoTransactionMigrationLock(waiter, { timeoutMs: 300, pollMs: 50 })).rejects.toThrow(/Timed out/);
    // A migrator that finds the lock held does not journal: applyPendingMigrations waits.
    const hash = createHash("sha256").update(await readMigration(INDEX_MIGRATION)).digest("hex");
    await holder`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash}`;
    let applied = false;
    const run = applyPendingMigrations(dbh.connectionString).then(() => { applied = true; });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(applied).toBe(false);
    await holder.unsafe(`SELECT pg_advisory_unlock(${NO_TRANSACTION_MIGRATION_LOCK_KEY})`);
    await run;
    expect(applied).toBe(true);
    expect((await inspectMigrations(dbh.connectionString)).status).toBe("upToDate");
  }, 240_000);
  it("journals a no-transaction migration only while this session holds the lock", async () => {
    const dbh = await startEmbeddedPostgresTestDatabase("wakeup-storm-idx-journal-");
    cleanups.push(() => dbh.cleanup());
    const sql = postgres(dbh.connectionString, { max: 1, onnotice: () => {} });
    cleanups.push(async () => { await sql.end(); });
    const table = '"drizzle"."__drizzle_migrations"';
    const cols = new Set(["hash", "created_at"]);
    const count = async () => Number((await sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations WHERE hash = 'lock-test'`)[0]?.n);

    // Simulates a reconnect after the lock check: the new session holds no lock, so nothing is journaled.
    await expect(
      recordMigrationHistoryEntry(sql, table, cols, "lock-test.sql", "lock-test", Date.now(), {
        requireAdvisoryLockKey: NO_TRANSACTION_MIGRATION_LOCK_KEY,
      }),
    ).rejects.toThrow(/Lost the no-transaction migration lock/);
    expect(await count()).toBe(0);

    await acquireNoTransactionMigrationLock(sql);
    await recordMigrationHistoryEntry(sql, table, cols, "lock-test.sql", "lock-test", Date.now(), {
      requireAdvisoryLockKey: NO_TRANSACTION_MIGRATION_LOCK_KEY,
    });
    expect(await count()).toBe(1);
    await sql.unsafe(`SELECT pg_advisory_unlock(${NO_TRANSACTION_MIGRATION_LOCK_KEY})`);
  }, 240_000);
});
