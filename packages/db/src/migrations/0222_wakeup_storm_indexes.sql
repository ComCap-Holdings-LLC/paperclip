-- paperclip:migration-no-transaction
-- The first two indexes were created by hand on paperclip-eu on 2026-12-24
-- during the agent_wakeup_requests wakeup storm. Same names, so this is a
-- no-op where they exist. heartbeat_runs_wakeup_request_id_idx serves the
-- agent_wakeup_requests FK check, which otherwise seq-scans heartbeat_runs
-- for every deleted wakeup row. CONCURRENTLY keeps writes open on these hot
-- tables; the runner applies this file outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "agent_wakeup_requests_company_live_status_idx" ON "agent_wakeup_requests" USING btree ("company_id","status","agent_id") WHERE "agent_wakeup_requests"."status" in ('queued', 'deferred_issue_execution', 'claimed');--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "cost_events_company_issue_idx" ON "cost_events" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "heartbeat_runs_wakeup_request_id_idx" ON "heartbeat_runs" USING btree ("wakeup_request_id");
