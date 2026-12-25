import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  issueWatchdogs,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.ts", () => ({
  getTelemetryClient: () => ({ track: vi.fn() }),
}));

vi.mock("@paperclipai/shared/telemetry", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/shared/telemetry")>(
    "@paperclipai/shared/telemetry",
  );
  return {
    ...actual,
    trackAgentFirstHeartbeat: vi.fn(),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";
import { recoveryService } from "../services/recovery/service.ts";
import { createAutomaticDispatchGate } from "../services/recovery/automatic-dispatch-gate.ts";
import {
  SKIPPED_WAKEUP_COALESCE_WINDOW_MS,
  recordSkippedWakeup,
} from "../services/skipped-wakeup-coalescing.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres wakeup storm guard tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("wakeup storm guards", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-wakeup-storm-guards-");
    db = createDb(tempDb.connectionString);
    const now = new Date();
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Responsible User",
      email: "responsible-user@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
  }, 60_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueWatchdogs);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Storm Co",
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, overrides: Partial<typeof agents.$inferInsert> = {}) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name: overrides.name ?? `Agent ${id.slice(0, 6)}`,
      role: "engineer",
      status: overrides.status ?? "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: overrides.runtimeConfig ?? {},
      permissions: {},
    });
    return id;
  }

  let issueNumber = 0;
  async function seedTodoIssue(companyId: string, agentId: string | null) {
    const id = randomUUID();
    issueNumber += 1;
    await db.insert(issues).values({
      id,
      companyId,
      title: "Assigned todo",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber,
      identifier: `STORM-${issueNumber}`,
      createdAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    return id;
  }

  async function wakeRows(agentId: string) {
    return db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
  }

  describe("fix 1: repeated skipped wakeups coalesce", () => {
    it("writes one row per agent, issue and reason when wakeOnDemand is disabled", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, { runtimeConfig: { heartbeat: { wakeOnDemand: false } } });
      const issueA = await seedTodoIssue(companyId, agentId);
      const issueB = await seedTodoIssue(companyId, agentId);
      const heartbeat = heartbeatService(db);

      for (let i = 0; i < 5; i += 1) {
        expect(await heartbeat.wakeup(agentId, { source: "assignment", reason: "issue_assigned", payload: { issueId: issueA } }))
          .toBeNull();
      }
      await heartbeat.wakeup(agentId, { source: "assignment", reason: "issue_assigned", payload: { issueId: issueB } });

      const rows = await wakeRows(agentId);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.status === "skipped" && row.reason === "heartbeat.wakeOnDemand.disabled")).toBe(true);
      const rowA = rows.find((row) => row.payload?.issueId === issueA);
      const rowB = rows.find((row) => row.payload?.issueId === issueB);
      expect(rowA?.coalescedCount).toBe(4);
      expect(rowB?.coalescedCount).toBe(0);
    });

    it("coalesces pull agents whose dispatch is disabled", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, {
        runtimeConfig: { executionModel: "pull", pull: { dispatchEnabled: false }, heartbeat: { enabled: false } },
      });
      const issueId = await seedTodoIssue(companyId, agentId);
      const heartbeat = heartbeatService(db);

      for (let i = 0; i < 3; i += 1) {
        await heartbeat.wakeup(agentId, { source: "assignment", reason: "issue_assigned", payload: { issueId } });
      }
      // A wake without an issue is its own coalescing key.
      await heartbeat.wakeup(agentId, { source: "on_demand", reason: "manual" });
      await heartbeat.wakeup(agentId, { source: "on_demand", reason: "manual" });

      const rows = await wakeRows(agentId);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.reason === "heartbeat.pull_dispatch_disabled")).toBe(true);
      expect(rows.find((row) => row.payload?.issueId === issueId)?.coalescedCount).toBe(2);
      expect(rows.find((row) => row.source === "on_demand")?.coalescedCount).toBe(1);
    });

    it("starts a new row after the coalescing window and never coalesces other skip reasons", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const issueId = await seedTodoIssue(companyId, agentId);
      const base = {
        companyId,
        agentId,
        source: "assignment",
        payload: { issueId },
      };
      const t0 = new Date();
      await recordSkippedWakeup(db, { ...base, reason: "heartbeat.wakeOnDemand.disabled", requestedAt: t0 }, { now: t0 });
      const later = new Date(t0.getTime() + 10 * 60 * 1000);
      expect(await recordSkippedWakeup(db, { ...base, reason: "heartbeat.wakeOnDemand.disabled" }, { now: later }))
        .toBe("coalesced");
      const afterWindow = new Date(t0.getTime() + SKIPPED_WAKEUP_COALESCE_WINDOW_MS + 1_000);
      expect(
        await recordSkippedWakeup(
          db,
          { ...base, reason: "heartbeat.wakeOnDemand.disabled", requestedAt: afterWindow },
          { now: afterWindow },
        ),
      ).toBe("inserted");

      expect(await recordSkippedWakeup(db, { ...base, reason: "budget.blocked" })).toBe("inserted");
      expect(await recordSkippedWakeup(db, { ...base, reason: "budget.blocked" })).toBe("inserted");

      const rows = await wakeRows(agentId);
      expect(rows.filter((row) => row.reason === "heartbeat.wakeOnDemand.disabled")).toHaveLength(2);
      expect(rows.filter((row) => row.reason === "budget.blocked")).toHaveLength(2);
    });

    it("keeps first-seen in created_at and moves requested_at to the latest skip", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const issueId = await seedTodoIssue(companyId, agentId);
      const values = {
        companyId,
        agentId,
        source: "assignment",
        reason: "heartbeat.wakeOnDemand.disabled",
        payload: { issueId },
      };
      await recordSkippedWakeup(db, values);
      const [first] = await wakeRows(agentId);
      const later = new Date(first!.createdAt.getTime() + 20 * 60 * 1000);
      expect(await recordSkippedWakeup(db, values, { now: later })).toBe("coalesced");

      const [row] = await wakeRows(agentId);
      expect(row!.createdAt.getTime()).toBe(first!.createdAt.getTime());
      expect(row!.requestedAt.getTime()).toBe(later.getTime());
      expect(row!.finishedAt?.getTime()).toBe(later.getTime());
      expect(row!.coalescedCount).toBe(1);
    });

    it("does not merge skips that differ in taskId, wake context issue or requesting actor", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const taskA = await seedTodoIssue(companyId, agentId);
      const taskB = await seedTodoIssue(companyId, agentId);
      const base = { companyId, agentId, source: "on_demand", reason: "heartbeat.pull_dispatch_disabled" };

      await recordSkippedWakeup(db, { ...base, payload: { taskId: taskA } });
      await recordSkippedWakeup(db, { ...base, payload: { taskId: taskB } });
      await recordSkippedWakeup(db, { ...base, payload: { _paperclipWakeContext: { issueId: taskA } } });
      await recordSkippedWakeup(db, { ...base, payload: { _paperclipWakeContext: { issueId: taskB } } });
      await recordSkippedWakeup(db, { ...base, payload: { taskId: taskA }, requestedByActorType: "user" });
      expect(await wakeRows(agentId)).toHaveLength(5);
      // Wake-context taskId is part of the key too (the watchdog trigger reads it as an issue id).
      await recordSkippedWakeup(db, { ...base, payload: { _paperclipWakeContext: { taskId: taskA } } });
      await recordSkippedWakeup(db, { ...base, payload: { _paperclipWakeContext: { taskId: taskB } } });
      expect(await wakeRows(agentId)).toHaveLength(7);
      expect(
        await recordSkippedWakeup(db, { ...base, payload: { _paperclipWakeContext: { taskId: taskB } } }),
      ).toBe("coalesced");
      expect(await wakeRows(agentId)).toHaveLength(7);

      expect(await recordSkippedWakeup(db, { ...base, payload: { taskId: taskA } })).toBe("coalesced");
      expect(
        await recordSkippedWakeup(db, { ...base, payload: { _paperclipWakeContext: { issueId: taskB } } }),
      ).toBe("coalesced");
      expect(await wakeRows(agentId)).toHaveLength(7);
    });
  });

  describe("fix 2: the stranded-issue dispatcher gates wakes per agent", () => {
    function createRecovery(now: () => number, queued: () => unknown = () => ({ id: randomUUID() })) {
      // A non-null result means the wake was queued (heartbeat returns the run row).
      const enqueueWakeup = vi.fn(async () => queued() as never);
      const recovery = recoveryService(db, {
        enqueueWakeup,
        dispatchGate: createAutomaticDispatchGate({ now }),
      });
      return { recovery, enqueueWakeup };
    }

    it("builds no wakeup for agents whose every wake would be skipped or that are not invokable", async () => {
      const companyId = await seedCompany();
      const wakeOff = await seedAgent(companyId, { runtimeConfig: { heartbeat: { wakeOnDemand: false } } });
      const pullOff = await seedAgent(companyId, {
        runtimeConfig: { executionModel: "pull", pull: { dispatchEnabled: false } },
      });
      for (const agentId of [wakeOff, pullOff]) {
        await seedTodoIssue(companyId, agentId);
        await seedTodoIssue(companyId, agentId);
      }
      const { recovery, enqueueWakeup } = createRecovery(() => Date.now());

      const result = await recovery.reconcileStrandedAssignedIssues();

      expect(enqueueWakeup).not.toHaveBeenCalled();
      expect(result.assignmentDispatched).toBe(0);
      expect(result.skipped).toBe(4);
    });

    it("wakes an agent in error once per backoff window and resets when it leaves error", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, { status: "error" });
      for (let i = 0; i < 3; i += 1) await seedTodoIssue(companyId, agentId);
      let clock = Date.now();
      const { recovery, enqueueWakeup } = createRecovery(() => clock);

      await recovery.reconcileStrandedAssignedIssues();
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);

      // Next reconcile cycles inside the 5 minute window build nothing.
      clock += 60_000;
      await recovery.reconcileStrandedAssignedIssues();
      clock += 60_000;
      await recovery.reconcileStrandedAssignedIssues();
      expect(enqueueWakeup).toHaveBeenCalledTimes(1);

      // After the window: one probe, then the window doubles to 10 minutes.
      clock += 5 * 60_000;
      await recovery.reconcileStrandedAssignedIssues();
      expect(enqueueWakeup).toHaveBeenCalledTimes(2);
      clock += 6 * 60_000;
      await recovery.reconcileStrandedAssignedIssues();
      expect(enqueueWakeup).toHaveBeenCalledTimes(2);

      // Leaving error clears the backoff: every issue is dispatched again.
      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
      await recovery.reconcileStrandedAssignedIssues();
      expect(enqueueWakeup).toHaveBeenCalledTimes(5);
    });
  });

  describe("fix 2b: a skipped wake does not consume an error agent's backoff", () => {
    it("keeps trying the agent's other issues until one wake is actually queued", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, { status: "error" });
      for (let i = 0; i < 3; i += 1) await seedTodoIssue(companyId, agentId);
      const clock = Date.now();
      let calls = 0;
      // First candidate is skipped (e.g. dependency-blocked -> null); the second is queued.
      const enqueueWakeup = vi.fn(async () => {
        calls += 1;
        return (calls === 1 ? null : { id: randomUUID() }) as never;
      });
      const recovery = recoveryService(db, {
        enqueueWakeup,
        dispatchGate: createAutomaticDispatchGate({ now: () => clock }),
      });

      await recovery.reconcileStrandedAssignedIssues();
      // The skipped first wake left the window open, so a second issue was dispatched,
      // and that queued wake closed the window for the third.
      expect(enqueueWakeup).toHaveBeenCalledTimes(2);
    });
  });

  describe("fix 4: watchdog authority trigger", () => {
    async function seedWatchedIssue() {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const issueId = await seedTodoIssue(companyId, agentId);
      await db.insert(issueWatchdogs).values({
        companyId,
        issueId,
        watchdogAgentId: agentId,
        instructions: "Watch.",
        status: "active",
      });
      const epoch = async () =>
        db
          .select({ epoch: issueWatchdogs.authorityEpoch })
          .from(issueWatchdogs)
          .where(eq(issueWatchdogs.issueId, issueId))
          .then((rows) => Number(rows[0]?.epoch));
      return { companyId, agentId, issueId, epoch };
    }

    it("matches issues by uuid and ignores ids that are not canonical uuids", async () => {
      const { companyId, issueId, epoch } = await seedWatchedIssue();
      const before = await epoch();

      await db.execute(sql`select bump_task_watchdog_authority_for_issue(${companyId}::uuid, ${issueId})`);
      expect(await epoch()).toBe(before + 1);

      // Same set of matches as the old id::text comparison: no error, no bump.
      for (const value of ["not-a-uuid", "STORM-1", issueId.toUpperCase(), "", `{${issueId}}`]) {
        await db.execute(sql`select bump_task_watchdog_authority_for_issue(${companyId}::uuid, ${value})`);
      }
      await db.execute(sql`select bump_task_watchdog_authority_for_issue(${companyId}::uuid, null)`);
      expect(await epoch()).toBe(before + 1);

      const source = await db.execute(
        sql`select prosrc from pg_proc where proname = 'bump_task_watchdog_authority_for_issue'`,
      );
      const prosrc = String((source as unknown as Array<{ prosrc: string }>)[0]?.prosrc ?? "");
      expect(prosrc).toContain("id = target_issue_id_text::uuid");
      expect(prosrc).not.toContain("id::text");
    });

    it("does not bump authority when a skipped wakeup is coalesced or deleted", async () => {
      const { companyId, agentId, issueId, epoch } = await seedWatchedIssue();
      const before = await epoch();

      await recordSkippedWakeup(db, {
        companyId,
        agentId,
        source: "assignment",
        reason: "heartbeat.wakeOnDemand.disabled",
        payload: { issueId },
      });
      const afterInsert = await epoch();
      expect(afterInsert).toBe(before + 1);

      await recordSkippedWakeup(db, {
        companyId,
        agentId,
        source: "assignment",
        reason: "heartbeat.wakeOnDemand.disabled",
        payload: { issueId },
      });
      expect(await epoch()).toBe(afterInsert);

      await db
        .delete(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.status, "skipped")));
      expect(await epoch()).toBe(afterInsert);

      // Non-skipped rows still bump on update and delete.
      const [queued] = await db
        .insert(agentWakeupRequests)
        .values({ companyId, agentId, source: "assignment", status: "queued", payload: { issueId } })
        .returning();
      const afterQueuedInsert = await epoch();
      expect(afterQueuedInsert).toBe(afterInsert + 1);
      await db.update(agentWakeupRequests).set({ status: "skipped" }).where(eq(agentWakeupRequests.id, queued!.id));
      expect(await epoch()).toBe(afterQueuedInsert + 2);
    });
  });
});
