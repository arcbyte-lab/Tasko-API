-- v2-A3: the gaps v2-A1 found (arcbyte ideas/tasko/hacker/v2-domain-model.md).
-- Schema only; the routes that use these come with their features.

-- 0036: one named reviewer, on tasks that need proof.
ALTER TABLE tasks ADD COLUMN "reviewer_id" integer references "users"("id") on delete set null;

-- Every task that needs proof gets the default reviewer: its project's
-- person-in-charge, or the division's first lead by join date. A project with
-- no PIC falls back to the division's lead too.
UPDATE tasks SET reviewer_id = coalesce(
  (select pm.user_id from project_members pm
    where pm.project_id = tasks.project_id and pm.role = 'person-in-charge'
    order by pm.created_at, pm.id limit 1),
  (select dm.user_id from division_members dm
    where dm.division_id = tasks.division_id and dm.role_type in ('admin', 'supervisor')
    order by dm.created_at, dm.id limit 1))
where required_proof_type is not null and reviewer_id is null;

-- 0030: a proof rule is image, file or link (or none). SQLite can't add a CHECK
-- to an existing column without rebuilding `tasks`, so triggers refuse the rest.
CREATE TRIGGER tasks_proof_rule_insert BEFORE INSERT ON tasks
WHEN new.required_proof_type is not null and new.required_proof_type not in ('image', 'file', 'link')
BEGIN SELECT RAISE(ABORT, 'required_proof_type must be image, file or link'); END;

CREATE TRIGGER tasks_proof_rule_update BEFORE UPDATE OF required_proof_type ON tasks
WHEN new.required_proof_type is not null and new.required_proof_type not in ('image', 'file', 'link')
BEGIN SELECT RAISE(ABORT, 'required_proof_type must be image, file or link'); END;

-- 0030: a proof is an image, a file or a link. Every proof so far is a link,
-- kept in `file`; an uploaded one keeps its R2 object key in `file_key`.
ALTER TABLE proofs ADD COLUMN "kind" varchar not null default 'link' check ("kind" in ('image', 'file', 'link'));
ALTER TABLE proofs ADD COLUMN "file_key" varchar;

-- 0024: a recurring task is a schedule. Copied from sqlite-schema.sql with
-- 0024's changes: Ended, ends_on, ends_after, run_count, paused_at, and an
-- assignee that may be empty. Its creator reviews its occurrences (0036).
-- tasks.recurring_task_id already exists; it points here.
CREATE TABLE "recurring_tasks" (
  "id" integer primary key autoincrement not null,
  "division_id" integer not null references "divisions"("id") on delete cascade,
  "creator_id" integer not null references "users"("id") on delete cascade,
  "assignee_id" integer references "users"("id") on delete set null,
  "name" varchar not null,
  "description" text,
  "priority_level" integer not null default '2',
  "required_proof_type" varchar check ("required_proof_type" in ('image', 'file', 'link')),
  "frequency" varchar not null check ("frequency" in ('daily', 'weekly', 'monthly', 'yearly')),
  "schedule_days" text,
  "schedule_day" varchar,
  "due_time" varchar,
  "status" varchar not null default 'Active' check ("status" in ('Active', 'Paused', 'Ended')),
  "paused_at" datetime,
  "ends_on" date,
  "ends_after" integer,
  "run_count" integer not null default 0,
  "last_run_at" datetime,
  "next_run_at" datetime,
  "created_at" datetime,
  "updated_at" datetime,
  "deleted_at" datetime
);
CREATE INDEX "recurring_tasks_division_id_index" on "recurring_tasks"("division_id");
CREATE INDEX "recurring_tasks_next_run_at_index" on "recurring_tasks"("status", "next_run_at");
