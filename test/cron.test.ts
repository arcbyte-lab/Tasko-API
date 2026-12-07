import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { nextSlot, runDue, type Rule } from '../src/recurring'
import { api, login } from './helpers'

// v2-A25: the cron that makes each schedule's next task (arcbyte decision 0024).

const rule = (r: Partial<Rule>): Rule => ({ frequency: 'daily', every: 1, weekdays: [], dueTime: '09:00', endsOn: null, endsAfter: null, ...r })
// The team's clock is UTC+7: 09:00 local is 02:00Z, 17:00 local is 10:00Z. 2026-10-12 is a Monday.
const at = (s: string) => Date.parse(s + 'Z')

describe('nextSlot', () => {
  it('steps days, listed weekdays, and every N weeks', () => {
    expect(nextSlot(rule({}), '2026-10-12 02:00:00', at('2026-10-12T02:00:00'))).toBe('2026-10-13 02:00:00')
    expect(nextSlot(rule({ frequency: 'weekly', weekdays: [1, 4] }), '2026-10-12 02:00:00', at('2026-10-12T02:00:00'))).toBe('2026-10-15 02:00:00')
    const fortnightly = rule({ frequency: 'weekly', every: 2, weekdays: [5], dueTime: '17:00' })
    expect(nextSlot(fortnightly, '2026-10-16 10:00:00', at('2026-10-16T10:00:00'))).toBe('2026-10-30 10:00:00')
  })

  it('clamps month ends, and leap days in a year', () => {
    expect(nextSlot(rule({ frequency: 'monthly' }), '2027-01-31 02:00:00', at('2027-01-31T02:00:00'))).toBe('2027-02-28 02:00:00')
    expect(nextSlot(rule({ frequency: 'yearly' }), '2028-02-29 02:00:00', at('2028-02-29T02:00:00'))).toBe('2029-02-28 02:00:00')
  })

  it('takes the rule’s time now: a change applies from the next task', () => {
    expect(nextSlot(rule({ dueTime: '10:00' }), '2026-10-12 02:00:00', at('2026-10-12T02:00:00'))).toBe('2026-10-13 03:00:00')
    expect(nextSlot(rule({ dueTime: '06:00' }), '2026-10-12 02:00:00', at('2026-10-12T02:00:00')), '06:00 local is the evening before in UTC').toBe('2026-10-12 23:00:00')
  })

  it('skips steps in the past, with no catch-up, keeping every N weeks in step', () => {
    expect(nextSlot(rule({}), '2026-10-01 02:00:00', at('2026-10-12T05:00:00'))).toBe('2026-10-13 02:00:00')
    const fortnightly = rule({ frequency: 'weekly', every: 2, weekdays: [5], dueTime: '17:00' })
    expect(nextSlot(fortnightly, '2026-10-16 10:00:00', at('2026-11-02T00:00:00')), 'Oct 30 has passed: Nov 13, not Nov 6').toBe('2026-11-13 10:00:00')
  })
})

// In the seed, Ana (2) is tech's admin; Budi (3) a member.
let ana: string
beforeEach(async () => {
  ana = await login('ana@arcbyte.dev')
})

const create = async (r: object, assigneeId: number | null = 3) =>
  (await api(ana, '/divisions/1/recurring', { method: 'POST', body: JSON.stringify({ name: 'Standup notes', assigneeId, rule: { frequency: 'daily', dueTime: '09:00', ...r } }) })).json() as Promise<any>
const tasksOf = async (id: number) =>
  (await env.DB.prepare('select id, due_date, creator_id from tasks where recurring_task_id = ? order by due_date').bind(id).all<any>()).results
const schedule = (id: number) => env.DB.prepare('select status, run_count, next_run_at from recurring_tasks where id = ?').bind(id).first<any>()
/** Makes the current task come due an hour ago, as if time had passed. */
const comeDue = (id: number) =>
  env.DB.batch([
    env.DB.prepare("update tasks set due_date = datetime('now', '-1 hours') where recurring_task_id = ?").bind(id),
    env.DB.prepare("update recurring_tasks set next_run_at = datetime('now', '-1 hours') where id = ?").bind(id),
  ])
const DAY = 86_400_000

describe('runDue', () => {
  it('makes the next task once the current one comes due, even undone, and tells the assignee', async () => {
    const s = await create({})
    expect(await runDue(env.DB), 'nothing is due yet').toBe(0)
    await comeDue(s.id)
    expect(await runDue(env.DB)).toBe(1)
    const [old, next] = await tasksOf(s.id)
    expect(Date.parse(next.due_date.replace(' ', 'T') + 'Z')).toBeGreaterThan(Date.now())
    expect(next.creator_id, 'the schedule’s creator, a reviewer (0040)').toBe(2)
    expect(await schedule(s.id)).toMatchObject({ status: 'Active', run_count: 2, next_run_at: next.due_date })
    expect(old.id).toBeLessThan(next.id)
    const told = await env.DB.prepare("select count(*) n from notifications where notifiable_id = 3 and type = 'task_assigned'").first<number>('n')
    expect(told).toBe(2)
    expect(await runDue(env.DB), 'and nothing more until that one comes due').toBe(0)
  })

  it('two runs at once make one task', async () => {
    const s = await create({})
    await comeDue(s.id)
    expect((await Promise.all([runDue(env.DB), runDue(env.DB)])).reduce((a, b) => a + b)).toBe(1)
    expect(await tasksOf(s.id)).toHaveLength(2)
  })

  it('ends a schedule that has run out, and leaves paused and ended ones alone', async () => {
    const once = await create({ endsAfter: 1 })
    const paused = await create({})
    const stopped = await create({})
    await api(ana, `/recurring/${paused.id}/pause`, { method: 'POST' })
    await api(ana, `/recurring/${stopped.id}/stop`, { method: 'POST' })
    for (const s of [once, paused, stopped]) await comeDue(s.id)
    expect(await runDue(env.DB)).toBe(0)
    expect(await schedule(once.id)).toMatchObject({ status: 'Ended', run_count: 1, next_run_at: null })
    expect((await schedule(paused.id)).status).toBe('Paused')
    for (const s of [once, paused, stopped]) expect(await tasksOf(s.id)).toHaveLength(1)
  })

  it('a schedule not started yet makes its first task when its start day begins, due at its first slot', async () => {
    const start = new Date(Date.now() + 7 * 3600_000 + DAY).toISOString().slice(0, 10)
    const s = await create({ startsOn: start }, null)
    const morning = Date.parse(start + 'T00:00:00Z') - 7 * 3600_000 + 60_000
    expect(await runDue(env.DB, morning - 2 * 60_000), 'the evening before').toBe(0)
    expect(await runDue(env.DB, morning)).toBe(1)
    const [first] = await tasksOf(s.id)
    expect(first.due_date).toBe(`${start} 02:00:00`)
    expect(await schedule(s.id)).toMatchObject({ run_count: 1, next_run_at: first.due_date })
    expect(await runDue(env.DB, morning + 3600_000), 'once').toBe(0)
  })

  it('after a change of time, the next task takes the new time', async () => {
    const s = await create({})
    await api(ana, `/recurring/${s.id}`, { method: 'PATCH', body: JSON.stringify({ rule: { dueTime: '14:30' } }) })
    await comeDue(s.id)
    await runDue(env.DB)
    const [, next] = await tasksOf(s.id)
    expect(next.due_date.slice(11)).toBe('07:30:00')
  })
})
