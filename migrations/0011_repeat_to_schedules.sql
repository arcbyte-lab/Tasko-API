-- v2-A22 (arcbyte decision 0024): a repeat stops riding on a task and becomes
-- a schedule. Each series' head task (its live `repeat`, or its `repeat_ended`)
-- becomes one recurring_tasks row, Active or Ended, keeping the series id as
-- its id so every occurrence links by the same number. Nothing wrote
-- recurring_tasks before this, so those ids are free.
--
-- The rule maps onto 0024's columns: unit -> frequency, {every, weekdays} ->
-- schedule_days, the head's local (UTC+7) time -> due_time, until -> ends_on,
-- and the count left -> ends_after, counted from the first occurrence. A live
-- schedule's next run is its current occurrence's due date: that is when the
-- next one gets created.
INSERT INTO recurring_tasks (id, division_id, creator_id, assignee_id, name, description, priority_level,
  required_proof_type, frequency, schedule_days, due_time, status, ends_on, ends_after, run_count,
  last_run_at, next_run_at, created_at, updated_at)
SELECT s.id, t.division_id, t.creator_id, t.assignee_id, t.name, t.description, t.priority_level,
  t.required_proof_type,
  CASE json_extract(s.rule, '$.unit') WHEN 'day' THEN 'daily' WHEN 'week' THEN 'weekly' WHEN 'month' THEN 'monthly' ELSE 'yearly' END,
  json_object('every', json_extract(s.rule, '$.every'), 'weekdays', json(coalesce(json_extract(s.rule, '$.weekdays'), '[]'))),
  strftime('%H:%M', t.due_date, '+7 hours'),
  CASE WHEN t.repeat IS NULL THEN 'Ended' ELSE 'Active' END,
  json_extract(s.rule, '$.until'),
  s.runs + json_extract(s.rule, '$.count') - 1,
  s.runs, s.last_run, CASE WHEN t.repeat IS NULL THEN NULL ELSE t.due_date END,
  s.first_run, CURRENT_TIMESTAMP
FROM tasks t
JOIN (
  SELECT h.id task_id, coalesce(h.series_id, h.id) id, coalesce(h.repeat, h.repeat_ended) rule,
    (SELECT count(*) FROM tasks o WHERE o.series_id = h.series_id OR o.id = h.id) runs,
    (SELECT max(o.created_at) FROM tasks o WHERE o.series_id = h.series_id OR o.id = h.id) last_run,
    (SELECT min(o.created_at) FROM tasks o WHERE o.series_id = h.series_id OR o.id = h.id) first_run
  FROM tasks h WHERE h.repeat IS NOT NULL OR h.repeat_ended IS NOT NULL
) s ON s.task_id = t.id;

UPDATE tasks SET recurring_task_id = coalesce(series_id, id)
WHERE coalesce(series_id, id) IN (SELECT id FROM recurring_tasks)
  AND (series_id IS NOT NULL OR repeat IS NOT NULL OR repeat_ended IS NOT NULL);

ALTER TABLE tasks DROP COLUMN "repeat";
ALTER TABLE tasks DROP COLUMN "repeat_ended";
ALTER TABLE tasks DROP COLUMN "series_id";

CREATE INDEX "tasks_recurring_task_id_index" on "tasks"("recurring_task_id");
