import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A5: seed/variants.json becomes SQL and a fixture with the same ids.

const v = variants as unknown as Variants
const { statements, fixture } = variantsSql(v)
const f = fixture as Record<string, { id: number; slug: string; [k: string]: unknown }[]>
const one = <T>(sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).first<T>()
const idOf = (kind: string, slug: string) => f[kind].find((r) => r.slug === slug)!.id

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

describe('variants.sql', () => {
  it('writes one row per entry, with the fixture’s ids', async () => {
    const tables: [string, string][] = [
      ['users', 'users'], ['divisions', 'divisions'], ['divisionMembers', 'division_members'], ['projects', 'projects'],
      ['projectMembers', 'project_members'], ['tasks', 'tasks'], ['personalTasks', 'personal_tasks'], ['recurring', 'recurring_tasks'],
    ]
    for (const [kind, table] of tables) {
      const { results } = await env.DB.prepare(`select id from ${table} order by id`).all<{ id: number }>()
      expect(results.map((r) => r.id), kind).toEqual(f[kind].map((r) => r.id))
    }
  })

  it('names no reviewer on any task: who reviews follows the roles (0040)', async () => {
    expect(await one('select 1 from tasks where reviewer_id is not null')).toBeNull()
  })

  it('makes Ana tech’s first lead by join date', async () => {
    const lead = await one<{ name: string }>(
      `select u.name from division_members m join users u on u.id = m.user_id
       where m.division_id = ? and m.role_type in ('admin', 'supervisor') order by m.created_at, m.id limit 1`,
      idOf('divisions', 'tech'),
    )
    expect(lead!.name).toBe('Ana')
  })

  it('keeps the cancelled project and Hana’s must-change-password', async () => {
    expect((await one<{ s: string }>('select status s from projects where id = ?', idOf('projects', 'legacy-cms')))!.s).toBe('cancelled')
    expect((await one<{ m: number }>('select must_change_password m from users where id = ?', idOf('users', 'hana')))!.m).toBe(1)
  })

  it('puts due dates on the right day, in the team’s day', async () => {
    // Days from today in UTC+7, the same arithmetic as the SQL.
    const teamDay = (n: number) => {
      const d = new Date(Date.now() + 7 * 3600_000)
      d.setUTCDate(d.getUTCDate() + n)
      return d.toISOString().slice(0, 10)
    }
    for (const t of v.tasks.filter((t) => t.dueInDays !== undefined)) {
      const row = await one<{ d: string }>("select date(due_date, '+7 hours') d from tasks where id = ?", idOf('tasks', t.id))
      expect(row!.d, t.id).toBe(teamDay(t.dueInDays as number))
    }
  })

  it('sends a task in review with its proof', async () => {
    const id = idOf('tasks', 'web-review')
    expect((await one<{ k: string }>('select kind k from proofs where task_id = ?', id))!.k).toBe('link')
  })

  it('answers /tabs for Mira', async () => {
    const res = await api(await login('mira@arcbyte.dev'), '/tabs')
    expect(res.status).toBe(200)
    const names = ((await res.json()) as { name: string }[]).map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['tech', 'tasko-web']))
  })
})

describe('notifications (v2-A6)', () => {
  it('land with their targets, as notify() writes them', async () => {
    const row = await one<{ data: string; read_at: string | null }>(
      "select data, read_at from notifications where id = 'n-review-requested'",
    )
    const data = JSON.parse(row!.data) as { actorId: number; taskId: number; taskName: string }
    expect(data.actorId).toBe(idOf('users', 'budi'))
    expect(data.taskId).toBe(idOf('tasks', 'web-to-review'))
    expect(data.taskName).toBe('Check the onboarding screenshots')
    expect(row!.read_at).toBeNull()
    const added = JSON.parse((await one<{ data: string }>("select data from notifications where id = 'n-added'"))!.data)
    expect(added.projectId).toBe(idOf('projects', 'tasko-app'))
  })

  it('reach Mira through GET /notifications, newest first, two unread', async () => {
    const res = await api(await login('mira@arcbyte.dev'), '/notifications')
    expect(res.status).toBe(200)
    const list = (await res.json()) as { id: string; text: string; readAt: string | null }[]
    expect(list.map((n) => n.id)).toEqual(['n-assigned', 'n-review-requested', 'n-yesterday', 'n-reviewed', 'n-added'])
    expect(list[1].text).toBe('Budi sent Check the onboarding screenshots for review')
    expect(list.filter((n) => n.readAt === null)).toHaveLength(2)
  })
})

describe('the fixture', () => {
  it('points every reference at the same integer id the SQL uses', () => {
    const t = f.tasks.find((t) => t.slug === 'web-review')!
    expect(t.assignee).toBe(idOf('users', 'budi'))
    expect(t.creator).toBe(idOf('users', 'ana'))
    expect(t.project).toBe(idOf('projects', 'tasko-web'))
    expect(t.code).toMatch(/^TECH-\d{4}$/)
    const n = f.notifications.find((n) => n.slug === 'n-review-requested')!
    expect(n.id).toBe('n-review-requested')
    expect(n.task).toBe(idOf('tasks', 'web-to-review'))
  })
})

describe('notification pages (v2-B11)', () => {
  it('Ana has more than one page of ten, two unread', async () => {
    const list = (await (await api(await login('ana@arcbyte.dev'), '/notifications')).json()) as { readAt: string | null }[]
    expect(list.length).toBeGreaterThan(10)
    expect(list.filter((n) => n.readAt === null)).toHaveLength(2)
  })
})

describe('recurring schedules (F8)', () => {
  it('link their occurrences, count them, and set the next run from the latest one', async () => {
    const { results } = await env.DB.prepare(
      `select r.id, r.status, r.run_count, r.due_time, r.next_run_at, r.next_run_at > datetime('now') later,
         (select count(*) from tasks t where t.recurring_task_id = r.id) linked,
         (select max(t.due_date) from tasks t where t.recurring_task_id = r.id) latest,
         (select count(*) from tasks t where t.recurring_task_id = r.id and strftime('%H:%M', t.due_date, '+7 hours') != r.due_time) off_time
       from recurring_tasks r order by r.id`,
    ).all<any>()
    expect(results).toHaveLength(f.recurring.length)
    for (const r of results) {
      expect(r.run_count, `${r.id}`).toBe(r.linked)
      expect(r.off_time, `${r.id}: due at its time`).toBe(0)
      if (r.status !== 'Active') expect(r.next_run_at, `${r.id}`).toBeNull()
      else if (r.linked) expect(r.next_run_at, `${r.id}`).toBe(r.latest)
      else expect(r.later, `${r.id}: starts later`).toBe(1)
    }
  })

  it('keeps the schedule as {every, weekdays} (0024)', async () => {
    const s = (await one<{ d: string }>('select schedule_days d from recurring_tasks where id = ?', idOf('recurring', 'rec-sprint-report')))!
    expect(JSON.parse(s.d)).toEqual({ every: 2, weekdays: [5] })
  })
})
