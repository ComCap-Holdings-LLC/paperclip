import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests } from "@paperclipai/db";

/**
 * Skip reasons that repeat on every wake for as long as the agent stays
 * configured that way. Writing one `skipped` row per wake for them produced
 * ~42M rows on paperclip-eu (Dec 2026). A repeat skip with the same key
 * (agent, reason, source, trigger detail, requesting actor type and the
 * payload's issueId / taskId / _paperclipWakeContext.issueId / _paperclipWakeContext.taskId) bumps
 * `coalesced_count` on a row created inside the window instead of inserting.
 * `created_at` keeps the first skip and `requested_at` / `finished_at` move to
 * the latest, so wake diagnostics (ordered by requested_at) stay current.
 * The lookup and the insert are not atomic: two concurrent first skips can
 * both insert. That only adds a row; nothing is lost.
 */
export const COALESCED_SKIP_REASONS: ReadonlySet<string> = new Set([
  "heartbeat.wakeOnDemand.disabled",
  "heartbeat.pull_dispatch_disabled",
]);

export const SKIPPED_WAKEUP_COALESCE_WINDOW_MS = 60 * 60 * 1000;

export type SkippedWakeupValues = typeof agentWakeupRequests.$inferInsert & {
  reason: string;
};

function readString(record: unknown, key: string): string | null {
  const value = record && typeof record === "object" ? (record as Record<string, unknown>)[key] : null;
  return typeof value === "string" ? value : null;
}

export async function recordSkippedWakeup(
  db: Db,
  values: SkippedWakeupValues,
  opts: { now?: Date; windowMs?: number } = {},
): Promise<"inserted" | "coalesced"> {
  const now = opts.now ?? new Date();
  const row = { ...values, status: "skipped", finishedAt: values.finishedAt ?? now };

  if (COALESCED_SKIP_REASONS.has(values.reason)) {
    const windowStart = new Date(now.getTime() - (opts.windowMs ?? SKIPPED_WAKEUP_COALESCE_WINDOW_MS));
    const payload = values.payload ?? null;
    const issueId = readString(payload, "issueId");
    const taskId = readString(payload, "taskId");
    const wakeContextIssueId = readString(payload?._paperclipWakeContext, "issueId");
    const wakeContextTaskId = readString(payload?._paperclipWakeContext, "taskId");
    // Plain equality on issueId when present so the lookup can use
    // (company_id, payload->>'issueId'); otherwise (company_id, agent_id, status).
    const issueMatch = issueId !== null
      ? sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`
      : sql`${agentWakeupRequests.payload} ->> 'issueId' is null`;
    const existing = db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.companyId, values.companyId),
          eq(agentWakeupRequests.agentId, values.agentId),
          eq(agentWakeupRequests.status, "skipped"),
          eq(agentWakeupRequests.reason, values.reason),
          eq(agentWakeupRequests.source, values.source),
          issueMatch,
          sql`${agentWakeupRequests.payload} ->> 'taskId' is not distinct from ${taskId}::text`,
          sql`${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId' is not distinct from ${wakeContextIssueId}::text`,
          sql`${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId' is not distinct from ${wakeContextTaskId}::text`,
          sql`${agentWakeupRequests.triggerDetail} is not distinct from ${values.triggerDetail ?? null}::text`,
          sql`${agentWakeupRequests.requestedByActorType} is not distinct from ${values.requestedByActorType ?? null}::text`,
          gte(agentWakeupRequests.createdAt, windowStart),
        ),
      )
      .orderBy(desc(agentWakeupRequests.createdAt))
      .limit(1);
    const coalesced = await db
      .update(agentWakeupRequests)
      .set({
        coalescedCount: sql`${agentWakeupRequests.coalescedCount} + 1`,
        requestedAt: now,
        finishedAt: now,
        updatedAt: now,
      })
      .where(inArray(agentWakeupRequests.id, existing))
      .returning({ id: agentWakeupRequests.id });
    if (coalesced.length > 0) return "coalesced";
  }

  await db.insert(agentWakeupRequests).values(row);
  return "inserted";
}
