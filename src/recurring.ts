import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { AppEnv } from './auth'
import { notify } from './notifications'
import { isLead } from './projects'
import { nextDue, type Repeat } from './repeat'
import { assertMember, iso, TEAM_TASK_COLUMNS, toTask, type TaskRow } from './tabs'
import { assertAssignable, bad, insertTeamTask, readBody, readProofRule } from './tasks'

/**
 * Recurring tasks are schedules (arcbyte decision 0024): a `recurring_tasks`
 * row that creates ordinary tasks, its occurrences, one upcoming at a time.
 * `next_run_at` is when the next one is created: the current one's due date,
 * or, before the first (not started), the first slot. Every division member
 * reads them; only its leads write (0012; owner, 2026-12-07).
 */

export type Rule = {
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly'
  every: number
  weekdays: number[]
  dueTime: string
  endsOn: string | null
  endsAfter: number | null
}

export type Schedule = {
  id: number
  division_id: number
  creator_id: number
  assignee_id: number | null
  assignee_name?: string | null
  name: string
  description: string | null
  priority_level: number
  required_proof_type: string | null
  frequency: Rule['frequency']
  schedule_days: string | null
  due_time: string
  status: 'Active' | 'Paused' | 'Ended'
  paused_at: string | null
  ends_on: string | null
  ends_after: number | null
  run_count: number
  next_run_at: string | null
  created_at: string
}

const UNIT = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as const
// The team's day is UTC+7, as in repeat.ts.
const OFFSET = 7 * 3600_000
const toDb = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const fromDb = (s: string) => Date.parse(s.replace(' ', 'T') + 'Z')
/** The team's day, `YYYY-MM-DD`, of a UTC instant; and the instant its midnight falls. */
const teamDay = (ms: number) => toDb(ms + OFFSET).slice(0, 10)
const midnight = (day: string) => Date.parse(day + 'T00:00:00Z') - OFFSET

export function ruleOf(s: Schedule): Rule {
  const days = s.schedule_days ? (JSON.parse(s.schedule_days) as { every?: number; weekdays?: number[] }) : {}
  return { frequency: s.frequency, every: days.every ?? 1, weekdays: days.weekdays ?? [], dueTime: s.due_time, endsOn: s.ends_on, endsAfter: s.ends_after }
}

const repeatOf = (r: Rule): Repeat => ({ every: r.every, unit: UNIT[r.frequency], weekdays: r.weekdays, until: null, count: null })

/** The first slot of [r] at or after [from] (UTC ms), on the team's clock, as D1's UTC datetime. */
export function firstSlot(r: Rule, from: number): string {
  const [h, m] = r.dueTime.split(':').map(Number)
  const d = new Date(from + OFFSET)
  d.setUTCHours(h, m, 0, 0)
  if (r.frequency === 'weekly' && r.weekdays.length) while (!r.weekdays.includes(d.getUTCDay() || 7)) d.setUTCDate(d.getUTCDate() + 1)
  let slot = toDb(d.getTime() - OFFSET)
  while (fromDb(slot) < from) slot = nextDue(slot, repeatOf(r))!
  return slot
}

/** Whether a slot falls past the end: after N runs, or after the end date (a team day). */
export const pastEnd = (r: Rule, slot: string, runCount: number) =>
  (r.endsAfter !== null && runCount >= r.endsAfter) || (r.endsOn !== null && teamDay(fromDb(slot)) > r.endsOn)

/**
 * Creates [s]'s occurrence due at [slot], and moves the schedule on: one more
 * run, and the next is created when this one comes due. The occurrence's
 * creator is the schedule's, so it reviews it with the division's leads (0040).
 * Only while [s] is still active and unmoved since read, so two runs at once
 * (the cron overlapping itself, or a lead) never make the same task twice.
 */
export async function occur(db: D1Database, s: Schedule, slot: string, actorId: number) {
  const [, inserted] = await db.batch<TaskRow>([
    db.prepare(
      `update recurring_tasks set run_count = run_count + 1, last_run_at = datetime('now'), next_run_at = ?1, updated_at = datetime('now')
       where id = ?2 and status = 'Active' and next_run_at is ?3 and run_count = ?4`,
    ).bind(slot, s.id, s.next_run_at, s.run_count),
    insertTeamTask(
      db,
      { division_id: s.division_id, project_id: null, parent_id: null, creator_id: s.creator_id, assignee_id: s.assignee_id, required_proof_type: s.required_proof_type, recurring_task_id: s.id },
      { name: s.name, description: s.description, priority: s.priority_level, dueDate: slot },
      ' and changes() = 1',
    ),
  ])
  const task = inserted.results[0]
  if (task?.assignee_id != null) await notify(db, [task.assignee_id], 'task_assigned', { taskId: task.id, taskName: task.name, actorId })
  return task
}

/** [slot] moved to [time] on its own team day. */
function atTime(slot: string, time: string) {
  const [h, m] = time.split(':').map(Number)
  return toDb(midnight(teamDay(fromDb(slot))) + h * 3600_000 + m * 60_000)
}

/**
 * The slot after [after], at the rule's time now (a change applies from the
 * next task), skipping steps already past [now]: no catch-up (0024). Steps
 * from [after], so every N weeks keeps its weeks.
 */
export function nextSlot(r: Rule, after: string, now: number) {
  const step = (slot: string) => atTime(nextDue(slot, repeatOf(r))!, r.dueTime)
  let slot = step(after)
  while (fromDb(slot) < now) slot = step(slot)
  return slot
}

/**
 * The cron (0024), every 15 minutes: each active schedule whose next run has
 * passed gets its next task, even if the last isn't done, or ends once it has
 * run out. A schedule not started yet makes its first task when its start day
 * begins, due at its first slot, so the team sees it that morning. Returns how
 * many tasks it made.
 */
export async function runDue(db: D1Database, now = Date.now()) {
  const tomorrow = toDb(midnight(teamDay(now)) + 86_400_000)
  const { results } = await db
    .prepare(
      `${SELECT} where r.status = 'Active' and r.deleted_at is null and r.next_run_at is not null
       and (r.next_run_at <= ?1 or (r.run_count = 0 and r.next_run_at < ?2)) order by r.next_run_at, r.id`,
    )
    .bind(toDb(now), tomorrow)
    .all<Schedule>()
  let made = 0
  for (const s of results) {
    const r = ruleOf(s)
    const next = s.next_run_at!
    const slot = s.run_count === 0 && fromDb(next) >= now ? next : nextSlot(r, next, now)
    if (pastEnd(r, slot, s.run_count)) {
      await db
        .prepare("update recurring_tasks set status = 'Ended', next_run_at = null, updated_at = datetime('now') where id = ? and status = 'Active' and next_run_at is ?")
        .bind(s.id, next)
        .run()
    } else if (await occur(db, s, slot, s.creator_id)) made++
  }
  return made
}

/**
 * Runs [s] from [from]: its next occurrence at the next slot, or Ended when
 * that falls past its end. Its latest task, if still ahead, already is the
 * upcoming one (made before a pause), so it stays the next run and no second
 * task is made for its slot.
 */
async function runFrom(db: D1Database, s: Schedule, from: number, actorId: number) {
  const latest = await db
    .prepare('select max(due_date) d from tasks where recurring_task_id = ? and cancelled_date is null')
    .bind(s.id)
    .first<string | null>('d')
  if (latest && fromDb(latest) >= from) {
    await db.prepare("update recurring_tasks set next_run_at = ?, updated_at = datetime('now') where id = ?").bind(latest, s.id).run()
    return
  }
  const slot = firstSlot(ruleOf(s), from)
  if (pastEnd(ruleOf(s), slot, s.run_count)) {
    await db.prepare("update recurring_tasks set status = 'Ended', next_run_at = null, updated_at = datetime('now') where id = ?").bind(s.id).run()
  } else await occur(db, s, slot, actorId)
}

const toSchedule = (s: Schedule) => ({
  id: s.id,
  divisionId: s.division_id,
  name: s.name,
  note: s.description,
  priority: s.priority_level,
  proofRule: s.required_proof_type,
  creatorId: s.creator_id,
  assignee: s.assignee_id === null ? null : { id: s.assignee_id, name: s.assignee_name ?? null },
  rule: ruleOf(s),
  // Not started: active, with no occurrence yet.
  status: s.status === 'Ended' ? 'ended' : s.status === 'Paused' ? 'paused' : s.run_count === 0 ? 'notStarted' : 'active',
  nextRunAt: iso(s.next_run_at),
  runCount: s.run_count,
  left: s.ends_after === null ? null : Math.max(0, s.ends_after - s.run_count),
  pausedAt: iso(s.paused_at),
  createdAt: iso(s.created_at),
})

const SELECT = 'select r.*, u.name assignee_name from recurring_tasks r left join users u on u.id = r.assignee_id'

/** A date, `YYYY-MM-DD`, that exists. */
function readDay(v: unknown, field: string) {
  if (v == null) return null
  const ok = typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v + 'T00:00:00Z').toISOString().startsWith(v)
  if (!ok) throw bad(`${field} must be YYYY-MM-DD or null`)
  return v as string
}

/** The body's `rule`, checked; [base] fills what an edit leaves out. */
function readRule(v: unknown, base?: Rule): Rule & { startsOn: string | null } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad('rule must be an object')
  const b = { ...base, ...(v as Record<string, unknown>) } as Record<string, unknown>
  const { frequency, every = 1, weekdays = [], dueTime, endsOn = null, endsAfter = null } = b
  if (typeof frequency !== 'string' || !(frequency in UNIT)) throw bad('rule.frequency must be daily, weekly, monthly or yearly')
  if (!Number.isInteger(every) || (every as number) < 1 || (every as number) > 999) throw bad('rule.every must be 1 to 999')
  if (!Array.isArray(weekdays) || !weekdays.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw bad('rule.weekdays must be ISO weekdays, 1 (Monday) to 7')
  if (typeof dueTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dueTime)) throw bad('rule.dueTime must be HH:MM')
  if (endsAfter !== null && (!Number.isInteger(endsAfter) || (endsAfter as number) < 1)) throw bad('rule.endsAfter must be at least 1, or null')
  if (endsOn !== null && endsAfter !== null) throw bad('a rule ends on a date or after a count, not both')
  return {
    frequency: frequency as Rule['frequency'],
    every: every as number,
    weekdays: frequency === 'weekly' ? [...new Set(weekdays as number[])].sort() : [],
    dueTime,
    endsOn: readDay(endsOn, 'rule.endsOn'),
    endsAfter: endsAfter as number | null,
    startsOn: readDay(b.startsOn, 'rule.startsOn'),
  }
}

/** The schedule's own fields in the body; name and priority are required on create. */
function readFields(body: Record<string, unknown>, create: boolean) {
  const f: { name?: string; note?: string | null; priority?: number; proofRule?: string | null; assigneeId?: number | null } = {}
  if (create && !('name' in body)) throw bad('name is required')
  if ('name' in body) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw bad('name must be a non-empty string')
    f.name = body.name.trim()
  }
  if ('note' in body) {
    if (body.note !== null && typeof body.note !== 'string') throw bad('note must be a string or null')
    f.note = body.note as string | null
  }
  if ('priority' in body) {
    if (!Number.isInteger(body.priority) || (body.priority as number) < 1 || (body.priority as number) > 4) throw bad('priority must be 1 to 4')
    f.priority = body.priority as number
  }
  if ('proofRule' in body) f.proofRule = readProofRule(body.proofRule)
  if ('assigneeId' in body) {
    if (body.assigneeId !== null && !Number.isInteger(body.assigneeId)) throw bad('assigneeId must be a user id or null')
    f.assigneeId = body.assigneeId as number | null
  }
  return f
}

const loadSchedule = (db: D1Database, id: number | string) => db.prepare(`${SELECT} where r.id = ?`).bind(id).first<Schedule>()

/** The schedule, for a division member; with [write], for one of its leads. */
async function schedule(c: Context<AppEnv>, write = false) {
  const s = await loadSchedule(c.env.DB, c.req.param('id'))
  if (!s) throw new HTTPException(404, { message: 'No such recurring task' })
  await assertMember(c.env.DB, 'division', s.division_id, c.get('user').id)
  if (write && !(await isLead(c.env.DB, s.division_id, c.get('user').id))) throw leadsOnly()
  return s
}

const leadsOnly = () => new HTTPException(403, { message: 'Only a division admin or supervisor can change recurring tasks' })

export const recurring = new Hono<AppEnv>()

/** A division's schedules: active (not started among them) by next run, then paused, then ended. */
recurring.get('/divisions/:id{[0-9]+}/recurring', async (c) => {
  const id = Number(c.req.param('id'))
  const me = c.get('user').id
  await assertMember(c.env.DB, 'division', id, me)
  const { results } = await c.env.DB.prepare(
    `${SELECT} where r.division_id = ? and r.deleted_at is null
     order by case r.status when 'Active' then 0 when 'Paused' then 1 else 2 end, r.next_run_at, r.id`,
  )
    .bind(id)
    .all<Schedule>()
  return c.json({ canManage: await isLead(c.env.DB, id, me), schedules: results.map(toSchedule) })
})

/** One schedule and its occurrences, newest first. */
recurring.get('/recurring/:id{[0-9]+}', async (c) => {
  const s = await schedule(c)
  const { results } = await c.env.DB.prepare(
    `select ${TEAM_TASK_COLUMNS} from tasks where recurring_task_id = ? and cancelled_date is null order by due_date desc, id desc`,
  )
    .bind(s.id)
    .all<TaskRow>()
  return c.json({ ...toSchedule(s), canManage: await isLead(c.env.DB, s.division_id, c.get('user').id), occurrences: results.map(toTask) })
})

/** Creates a schedule and, unless it starts on a later day, its first occurrence at once. */
recurring.post('/divisions/:id{[0-9]+}/recurring', async (c) => {
  const id = Number(c.req.param('id'))
  const me = c.get('user').id
  await assertMember(c.env.DB, 'division', id, me)
  if (!(await isLead(c.env.DB, id, me))) throw leadsOnly()
  const body = await readBody(c)
  const f = readFields(body, true)
  const rule = readRule(body.rule)
  await assertAssignable(c.env.DB, 'division', id, f.assigneeId)
  const now = Date.now()
  const later = rule.startsOn !== null && rule.startsOn > teamDay(now)
  const slot = firstSlot(rule, later ? midnight(rule.startsOn!) : now)
  if (pastEnd(rule, slot, 0)) throw new HTTPException(422, { message: 'The rule ends before its first task' })
  const s = (await c.env.DB.prepare(
    `insert into recurring_tasks (division_id, creator_id, assignee_id, name, description, priority_level, required_proof_type,
       frequency, schedule_days, due_time, status, ends_on, ends_after, run_count, next_run_at, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, ?, 0, ?, datetime('now'), datetime('now')) returning id`,
  )
    .bind(
      id, me, f.assigneeId ?? null, f.name, f.note ?? null, f.priority ?? 2, f.proofRule ?? null,
      rule.frequency, JSON.stringify({ every: rule.every, weekdays: rule.weekdays }), rule.dueTime, rule.endsOn, rule.endsAfter, slot,
    )
    .first<{ id: number }>())!
  // ponytail: two writes; if the occurrence fails, the schedule waits as not started and the cron (v2-A25) makes it.
  if (!later) await occur(c.env.DB, (await loadSchedule(c.env.DB, s.id))!, slot, me)
  return c.json(toSchedule((await loadSchedule(c.env.DB, s.id))!), 201)
})

/**
 * Changes a schedule. Tasks already created keep their dates and details; the
 * change applies from the next one (0024). Before its first, the first slot
 * moves with the rule.
 */
recurring.patch('/recurring/:id{[0-9]+}', async (c) => {
  const s = await schedule(c, true)
  if (s.status === 'Ended') throw new HTTPException(409, { message: 'This recurring task has ended' })
  const body = await readBody(c)
  const f = readFields(body, false)
  const rule = 'rule' in body ? readRule(body.rule, ruleOf(s)) : ruleOf(s)
  if ('assigneeId' in f) await assertAssignable(c.env.DB, 'division', s.division_id, f.assigneeId)
  let next = s.next_run_at
  if (s.status === 'Active' && s.run_count === 0 && next) {
    next = firstSlot(rule, Math.max(Date.now(), midnight(rule.startsOn ?? teamDay(fromDb(next)))))
  }
  await c.env.DB.prepare(
    `update recurring_tasks set name = ?, description = ?, priority_level = ?, required_proof_type = ?, assignee_id = ?,
       frequency = ?, schedule_days = ?, due_time = ?, ends_on = ?, ends_after = ?, next_run_at = ?, updated_at = datetime('now')
     where id = ?`,
  )
    .bind(
      f.name ?? s.name, 'note' in f ? f.note : s.description, f.priority ?? s.priority_level,
      'proofRule' in f ? f.proofRule : s.required_proof_type, 'assigneeId' in f ? f.assigneeId : s.assignee_id,
      rule.frequency, JSON.stringify({ every: rule.every, weekdays: rule.weekdays }), rule.dueTime, rule.endsOn, rule.endsAfter, next, s.id,
    )
    .run()
  return c.json(toSchedule((await loadSchedule(c.env.DB, s.id))!))
})

/** Pause (owner, 2026-12-07): no new tasks until started; its open ones stay. */
recurring.post('/recurring/:id{[0-9]+}/pause', async (c) => {
  const s = await schedule(c, true)
  if (s.status !== 'Active') throw new HTTPException(409, { message: 'Only an active recurring task can be paused' })
  await c.env.DB.prepare(
    "update recurring_tasks set status = 'Paused', paused_at = datetime('now'), next_run_at = null, updated_at = datetime('now') where id = ? and status = 'Active'",
  )
    .bind(s.id)
    .run()
  return c.json(toSchedule((await loadSchedule(c.env.DB, s.id))!))
})

/** Start picks up at the next slot ahead, with no catch-up: its task is created at once. */
recurring.post('/recurring/:id{[0-9]+}/start', async (c) => {
  const s = await schedule(c, true)
  if (s.status !== 'Paused') throw new HTTPException(409, { message: 'Only a paused recurring task can be started' })
  const moved = await c.env.DB.prepare("update recurring_tasks set status = 'Active', paused_at = null, updated_at = datetime('now') where id = ? and status = 'Paused'")
    .bind(s.id)
    .run()
  if (moved.meta.changes) await runFrom(c.env.DB, { ...s, status: 'Active' }, Date.now(), c.get('user').id)
  return c.json(toSchedule((await loadSchedule(c.env.DB, s.id))!))
})

/** Stop ends it for good; its open tasks stay as one-off tasks, and it stays listed as ended (0013, 0031). */
recurring.post('/recurring/:id{[0-9]+}/stop', async (c) => {
  const s = await schedule(c, true)
  if (s.status === 'Ended') throw new HTTPException(409, { message: 'This recurring task has already ended' })
  await c.env.DB.prepare("update recurring_tasks set status = 'Ended', paused_at = null, next_run_at = null, updated_at = datetime('now') where id = ?")
    .bind(s.id)
    .run()
  return c.json(toSchedule((await loadSchedule(c.env.DB, s.id))!))
})

/** Delete removes the schedule and its waiting tasks; started and finished ones are kept and unlinked (0024). */
recurring.delete('/recurring/:id{[0-9]+}', async (c) => {
  const s = await schedule(c, true)
  await c.env.DB.batch([
    c.env.DB.prepare("delete from tasks where recurring_task_id = ? and status = 'waiting'").bind(s.id),
    c.env.DB.prepare('update tasks set recurring_task_id = null where recurring_task_id = ?').bind(s.id),
    c.env.DB.prepare('delete from recurring_tasks where id = ?').bind(s.id),
  ])
  return c.body(null, 204)
})
