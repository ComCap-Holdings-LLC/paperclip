-- bump_task_watchdog_authority_for_issue matched issues by id::text = <text>,
-- which cannot use the issues primary key. Compare by uuid instead. The text
-- is cast only when it is a canonical lowercase uuid, which is exactly the set
-- of strings id::text could ever equal, so matching is unchanged and invalid
-- input still returns without error.
CREATE OR REPLACE FUNCTION bump_task_watchdog_authority_for_issue(
  target_company_id uuid,
  target_issue_id_text text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  target issues%ROWTYPE;
BEGIN
  IF target_issue_id_text IS NULL
     OR target_issue_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN;
  END IF;

  SELECT * INTO target
    FROM issues
   WHERE id = target_issue_id_text::uuid
     AND company_id = target_company_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM bump_task_watchdog_authority_lineage(
    target.company_id,
    target.id,
    target.parent_id,
    target.hidden_at IS NULL AND target.harness_kind IS NULL,
    target.origin_kind <> 'task_watchdog'
  );
END;
$$;
--> statement-breakpoint
-- A skipped wakeup is not issue activity. Coalescing a repeat skip into an
-- existing skipped row (skipped -> skipped UPDATE) and purging skipped rows
-- (DELETE) no longer bump watchdog authority. Inserts and every transition
-- into or out of skipped still bump exactly as before.
CREATE OR REPLACE FUNCTION bump_task_watchdog_authority_on_wakeup_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  changed_row jsonb;
  changed_company_id uuid;
BEGIN
  IF TG_OP = 'DELETE' AND OLD.status = 'skipped' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'skipped' AND NEW.status = 'skipped' THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    changed_row := to_jsonb(OLD);
    changed_company_id := OLD.company_id;
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' ->> 'issueId');
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' ->> 'taskId');
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' -> '_paperclipWakeContext' ->> 'issueId');
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' -> '_paperclipWakeContext' ->> 'taskId');
  END IF;
  IF TG_OP <> 'DELETE' THEN
    changed_row := to_jsonb(NEW);
    changed_company_id := NEW.company_id;
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' ->> 'issueId');
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' ->> 'taskId');
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' -> '_paperclipWakeContext' ->> 'issueId');
    PERFORM bump_task_watchdog_authority_for_issue(changed_company_id, changed_row -> 'payload' -> '_paperclipWakeContext' ->> 'taskId');
  END IF;
  RETURN NULL;
END;
$$;
