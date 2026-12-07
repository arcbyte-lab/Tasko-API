import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { firstSlot, pastEnd, type Rule } from '../src/recurring'
import { api, login } from './helpers'

// v2-A24: the schedule routes (arcbyte decision 0024). In the seed, Ana (2) is
// tech's admin, a lead; Mira (1) and Budi (3) are plain members.

const rule = (r: Partial<Rule>): Rule => ({ frequency: 'daily', every: 1, weekdays: [], dueTime: '09:00', endsOn: null, endsAfter: null, ...r })
// 2026-10-12 is a Monday. 09:00 on the team's clock (UTC+7) is 02:00Z.
const at = (s: string) => Date.parse(s + 'Z')

describe('firstSlot', () => {
  it('today at the due time, or the next step when that has passed', () => {
    expect(firstSlot(rule({}), at('2026-10-12T01:00:00'))).toBe('2026-10-12 02:00:00')
    expect(firstSlot(rule({}), at('2026-10-12T03:00:00'))).toBe('2026-10-13 02:00:00')
  })

  it('the next listed weekday, on the team’s day', () => {
    const monThu = rule({ frequency: 'weekly', weekdays: [1, 4] })
    expect(firstSlot(monThu, at('2026-10-12T05:00:00')), 'Mon after 09:00 → Thu').toBe('2026-10-15 02:00:00')
    expect(firstSlot(monThu, at('2026-10-15T20:00:00')), 'Fri 03:00 local → next Mon').toBe('2026-10-19 02:00:00')
  })

  it('ends after N runs or past its end day', () => {
    expect(pastEnd(rule({ endsAfter: 3 }), '2026-10-12 02:00:00', 3)).toBe(true)
    expect(pastEnd(rule({ endsAfter: 3 }), '2026-10-12 02:00:00', 2)).toBe(false)
    expect(pastEnd(rule({ endsOn: '2026-10-12' }), '2026-10-12 16:59:00', 0), '23:59 local, the same day').toBe(false)
    expect(pastEnd(rule({ endsOn: '2026-10-12' }), '2026-10-12 17:00:00', 0), '00:00 local, the next day').toBe(true)
  })
})

let mira: string, ana: string
beforeEach(async () => {
  mira = await login()
  ana = await login('ana@arcbyte.dev')
})

const send = (method: string, path: string, body?: unknown, token = ana) =>
  api(token, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const json = async (res: Response | Promise<Response>) => (await res).json() as Promise<any>
const STANDUP = { name: 'Standup notes', assigneeId: 3, priority: 2, rule: { frequency: 'daily', dueTime: '09:00' } }
const create = async (body: object = STANDUP) => json(send('POST', '/divisions/1/recurring', body))
const occurrences = async (id: number) =>
  (await env.DB.prepare('select id, status, due_date, creator_id from tasks where recurring_task_id = ? order by id').bind(id).all<any>()).results
const teamDay = (offsetDays: number) => new Date(Date.now() + 7 * 3600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10)

describe('create', () => {
  it('by a lead: the schedule, and its first task at once, due at the next slot', async () => {
    const s = await create()
    expect(s).toMatchObject({ name: 'Standup notes', status: 'active', runCount: 1, assignee: { id: 3, name: 'Budi' }, creatorId: 2 })
    expect(s.rule).toEqual({ frequency: 'daily', every: 1, weekdays: [], dueTime: '09:00', endsOn: null, endsAfter: null })
    const [task] = await occurrences(s.id)
    expect(task).toMatchObject({ status: 'waiting', creator_id: 2 })
    expect(Date.parse(task.due_date.replace(' ', 'T') + 'Z')).toBe(Date.parse(s.nextRunAt))
    const due = Date.parse(s.nextRunAt)
    expect(due).toBeGreaterThanOrEqual(Date.now() - 1000)
    expect(due).toBeLessThan(Date.now() + 86_400_000)
    const told = await env.DB.prepare("select data from notifications where notifiable_id = 3 and type = 'task_assigned'").first<string>('data')
    expect(JSON.parse(told!)).toMatchObject({ taskId: task.id, taskName: 'Standup notes' })
  })

  it('starting on a later day: not started, no task yet, the first slot on that day', async () => {
    const start = teamDay(9)
    const s = await create({ ...STANDUP, rule: { frequency: 'monthly', every: 3, dueTime: '10:30', startsOn: start } })
    expect(s).toMatchObject({ status: 'notStarted', runCount: 0 })
    expect(await occurrences(s.id)).toEqual([])
    expect(Date.parse(s.nextRunAt)).toBe(Date.parse(start + 'T10:30:00Z') - 7 * 3600_000)
  })

  it('is refused to a member, a bad rule, an outsider as assignee, or a rule that ends first', async () => {
    expect((await send('POST', '/divisions/1/recurring', STANDUP, mira)).status).toBe(403)
    for (const bad of [{ frequency: 'hourly', dueTime: '09:00' }, { frequency: 'daily', dueTime: '9am' }, { frequency: 'daily', dueTime: '09:00', endsOn: '2027-01-01', endsAfter: 2 }]) {
      expect((await send('POST', '/divisions/1/recurring', { ...STANDUP, rule: bad })).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await send('POST', '/divisions/1/recurring', { ...STANDUP, rule: STANDUP.rule, name: ' ' })).status).toBe(400)
    await env.DB.prepare('update users set is_active = 0 where id = 3').run()
    expect((await send('POST', '/divisions/1/recurring', STANDUP)).status).toBe(422)
    const ended = { ...STANDUP, assigneeId: null, rule: { frequency: 'daily', dueTime: '09:00', endsOn: teamDay(-1) } }
    expect((await send('POST', '/divisions/1/recurring', ended)).status).toBe(422)
    expect((await env.DB.prepare('select count(*) n from recurring_tasks').first<number>('n'))).toBe(0)
  })
})

describe('read', () => {
  it('every member sees the list and each schedule; only a lead can manage', async () => {
    const s = await create()
    const list = await json(send('GET', '/divisions/1/recurring', undefined, mira))
    expect(list).toMatchObject({ canManage: false, schedules: [{ id: s.id, status: 'active' }] })
    expect((await json(send('GET', '/divisions/1/recurring'))).canManage).toBe(true)
    const one = await json(send('GET', `/recurring/${s.id}`, undefined, mira))
    expect(one).toMatchObject({ id: s.id, canManage: false })
    expect(one.occurrences).toHaveLength(1)
  })

  it('lists active by next run, then paused, then ended, with what is left', async () => {
    const a = await create({ ...STANDUP, name: 'A', rule: { frequency: 'daily', dueTime: '09:00', endsAfter: 4 } })
    const b = await create({ ...STANDUP, name: 'B' })
    const c = await create({ ...STANDUP, name: 'C' })
    await send('POST', `/recurring/${a.id}/stop`)
    await send('POST', `/recurring/${b.id}/pause`)
    const { schedules } = await json(send('GET', '/divisions/1/recurring'))
    expect(schedules.map((s: any) => [s.name, s.status])).toEqual([['C', 'active'], ['B', 'paused'], ['A', 'ended']])
    expect(schedules[2].left).toBe(3)
  })

  it('a schedule’s occurrences, newest first; an occurrence’s detail names its schedule and its reviewers (0040)', async () => {
    const s = await create({ ...STANDUP, rule: { frequency: 'weekly', weekdays: [1, 3, 5], dueTime: '09:00' } })
    await env.DB.prepare("update tasks set due_date = datetime(due_date, '-7 days') where recurring_task_id = ?").bind(s.id).run()
    await env.DB.prepare(
      `insert into tasks (code, division_id, creator_id, assignee_id, name, status, due_date, recurring_task_id)
       values ('TECH-0900', 1, 2, 3, 'Standup notes', 'waiting', datetime('now', '+1 days'), ?)`,
    ).bind(s.id).run()
    const { occurrences: occ } = await json(send('GET', `/recurring/${s.id}`))
    expect(occ.map((t: any) => t.code)).toEqual(['TECH-0900', expect.stringMatching(/^TECH-/)])
    const d = await json(send('GET', `/tasks/${occ[1].id}/detail`, undefined, mira))
    expect(d.recurring).toEqual({ id: s.id, name: 'Standup notes', rule: s.rule })
    expect(d.reviewers.map((r: any) => r.name)).toEqual(['Ana'])
    expect((await json(send('GET', '/tasks/1/detail', undefined, mira))).recurring).toBeNull()
  })

  it('outside the division: 403; no such schedule: 404', async () => {
    const s = await create()
    await env.DB.prepare('delete from division_members where user_id = 1').run()
    expect((await send('GET', `/recurring/${s.id}`, undefined, mira)).status).toBe(403)
    expect((await send('GET', '/divisions/1/recurring', undefined, mira)).status).toBe(403)
    expect((await send('GET', '/recurring/999')).status).toBe(404)
  })
})

describe('change', () => {
  it('applies from the next task: the one created keeps its date and name', async () => {
    const s = await create()
    const [before] = await occurrences(s.id)
    const changed = await json(send('PATCH', `/recurring/${s.id}`, { name: 'Daily standup', rule: { dueTime: '10:00' }, assigneeId: null }))
    expect(changed).toMatchObject({ name: 'Daily standup', assignee: null, nextRunAt: s.nextRunAt })
    expect(changed.rule).toMatchObject({ frequency: 'daily', dueTime: '10:00' })
    const [after] = await occurrences(s.id)
    expect(after.due_date).toBe(before.due_date)
    expect((await env.DB.prepare('select name from tasks where id = ?').bind(after.id).first<string>('name'))).toBe('Standup notes')
  })

  it('before its first task, the first slot moves with the rule', async () => {
    const s = await create({ ...STANDUP, rule: { frequency: 'daily', dueTime: '09:00', startsOn: teamDay(5) } })
    const moved = await json(send('PATCH', `/recurring/${s.id}`, { rule: { dueTime: '14:00' } }))
    expect(Date.parse(moved.nextRunAt) - Date.parse(s.nextRunAt)).toBe(5 * 3600_000)
  })

  it('is refused to a member, and once ended', async () => {
    const s = await create()
    expect((await send('PATCH', `/recurring/${s.id}`, { name: 'x' }, mira)).status).toBe(403)
    await send('POST', `/recurring/${s.id}/stop`)
    expect((await send('PATCH', `/recurring/${s.id}`, { name: 'x' })).status).toBe(409)
  })
})

describe('pause, start and stop', () => {
  it('pause makes no next run and keeps the open task; start makes the next one at once, with no catch-up', async () => {
    const s = await create()
    const paused = await json(send('POST', `/recurring/${s.id}/pause`))
    expect(paused).toMatchObject({ status: 'paused', nextRunAt: null })
    expect(paused.pausedAt).not.toBeNull()
    expect((await send('POST', `/recurring/${s.id}/pause`)).status).toBe(409)
    // Paused a while: its task's day has passed.
    await env.DB.prepare("update tasks set due_date = datetime('now', '-1 days') where recurring_task_id = ?").bind(s.id).run()
    const started = await json(send('POST', `/recurring/${s.id}/start`))
    expect(started).toMatchObject({ status: 'active', runCount: 2, pausedAt: null })
    expect(Date.parse(started.nextRunAt)).toBeGreaterThanOrEqual(Date.now() - 1000)
    expect(await occurrences(s.id)).toHaveLength(2)
    expect((await send('POST', `/recurring/${s.id}/start`)).status).toBe(409)
  })

  it('start keeps a task already ahead as the next one, and makes no second task for its slot', async () => {
    const s = await create()
    const [ahead] = await occurrences(s.id)
    await send('POST', `/recurring/${s.id}/pause`)
    const started = await json(send('POST', `/recurring/${s.id}/start`))
    expect(started).toMatchObject({ status: 'active', runCount: 1 })
    expect(Date.parse(started.nextRunAt)).toBe(Date.parse(ahead.due_date.replace(' ', 'T') + 'Z'))
    expect(await occurrences(s.id)).toHaveLength(1)
  })

  it('start ends it instead when it has run out', async () => {
    const s = await create({ ...STANDUP, rule: { frequency: 'daily', dueTime: '09:00', endsAfter: 1 } })
    await send('POST', `/recurring/${s.id}/pause`)
    await env.DB.prepare("update tasks set due_date = datetime('now', '-1 days') where recurring_task_id = ?").bind(s.id).run()
    expect(await json(send('POST', `/recurring/${s.id}/start`))).toMatchObject({ status: 'ended', nextRunAt: null, runCount: 1 })
  })

  it('stop ends it for good; its open task stays', async () => {
    const s = await create()
    expect(await json(send('POST', `/recurring/${s.id}/stop`))).toMatchObject({ status: 'ended', nextRunAt: null })
    expect(await occurrences(s.id)).toMatchObject([{ status: 'waiting' }])
    expect((await send('POST', `/recurring/${s.id}/stop`)).status).toBe(409)
    expect((await send('POST', `/recurring/${s.id}/start`)).status).toBe(409)
    expect((await send('POST', `/recurring/${s.id}/stop`, undefined, mira)).status).toBe(403)
  })
})

describe('delete', () => {
  it('removes the schedule and its waiting tasks; started and finished ones are kept and unlinked', async () => {
    const s = await create()
    const [waiting] = await occurrences(s.id)
    for (const status of ['in_progress', 'done']) {
      await env.DB.prepare(
        `insert into tasks (code, division_id, creator_id, name, status, recurring_task_id) values (?, 1, 2, 'Standup notes', ?, ?)`,
      ).bind(`TECH-09${status.length}`, status, s.id).run()
    }
    expect((await send('DELETE', `/recurring/${s.id}`, undefined, mira)).status).toBe(403)
    expect((await send('DELETE', `/recurring/${s.id}`)).status).toBe(204)
    expect((await send('GET', `/recurring/${s.id}`)).status).toBe(404)
    expect(await env.DB.prepare('select 1 from tasks where id = ?').bind(waiting.id).first()).toBeNull()
    const kept = await env.DB.prepare("select status, recurring_task_id r from tasks where name = 'Standup notes' order by status").all<any>()
    expect(kept.results).toEqual([{ status: 'done', r: null }, { status: 'in_progress', r: null }])
  })
})
