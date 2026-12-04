import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A11: the cases F3's frames and tests stand on.

type Row = { id: string; [k: string]: unknown }
const v = variants as unknown as Record<string, Row[]>
const tasksOf = (project: string) => v.tasks.filter((t) => t.project === project)
const roleOf = (user: string, project: string) =>
  v.projectMembers.find((m) => m.user === user && m.project === project)?.role

describe('seed/variants.json for F3', () => {
  it('has the held project, in progress, with a description and a due date', () => {
    const p = v.projects.find((p) => p.id === 'brand-refresh')!
    expect(p.status).toBe('in_progress')
    expect(p.description).toBeTruthy()
    expect(p.dueInDays).toBeDefined()
  })

  it("gives Info's counts every task status, and things they must leave out", () => {
    const tasks = tasksOf('brand-refresh')
    const counted = tasks.filter((t) => !t.parent && t.archivedDaysAgo === undefined)
    expect(new Set(counted.map((t) => t.status))).toEqual(new Set(['waiting', 'in_progress', 'review', 'done']))
    expect(tasks.some((t) => t.parent), 'a sub-task').toBe(true)
    expect(tasks.some((t) => t.archivedDaysAgo !== undefined), 'an archived task').toBe(true)
  })

  it('gives Duplicate an archived parent with a sub-task, an unassigned task and a review', () => {
    const tasks = tasksOf('brand-refresh')
    const archived = tasks.find((t) => t.archivedDaysAgo !== undefined)!
    expect(tasks.some((t) => t.parent === archived.id), 'a sub-task under an archived task').toBe(true)
    expect(tasks.some((t) => !t.assignee && !t.parent), 'an unassigned task').toBe(true)
    expect(tasks.some((t) => t.status === 'review'), 'a review').toBe(true)
    for (const t of tasks.filter((t) => t.parent)) {
      expect(tasks.findIndex((p) => p.id === t.parent), `${t.id} after its parent`).toBeLessThan(tasks.indexOf(t))
    }
  })

  it('has every project role, and a division lead who is a PIC', () => {
    expect(roleOf('mira', 'tasko-web')).toBe('owner')
    expect(roleOf('mira', 'tasko-app')).toBe('member')
    expect(roleOf('dimas', 'brand-refresh')).toBe('viewer')
    expect(roleOf('citra', 'brand-refresh')).toBe('person-in-charge')
    const citra = v.divisionMembers.find((m) => m.user === 'citra')!
    expect(['admin', 'supervisor']).toContain(citra.role)
  })

  it('leaves users in no project, for Add member', () => {
    const inAProject = new Set(v.projectMembers.map((m) => m.user))
    expect(v.users.filter((u) => !inAProject.has(u.id)).length).toBeGreaterThanOrEqual(2)
  })
})

describe('in the database', () => {
  beforeEach(async () => {
    const { statements } = variantsSql(variants as unknown as Variants)
    await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
  })

  it('writes sub-tasks under their parent, archived ones with a date, and the description', async () => {
    const row = (name: string) =>
      env.DB.prepare('select t.parent_id, t.cancelled_date, p.name parent from tasks t left join tasks p on p.id = t.parent_id where t.name = ?')
        .bind(name)
        .first<{ parent_id: number | null; cancelled_date: string | null; parent: string | null }>()
    expect((await row('Write the hero copy'))!.parent).toBe('Build the landing page')
    expect((await row('Old mascot sketches'))!.cancelled_date).not.toBeNull()
    expect((await row('Build the landing page'))!.cancelled_date).toBeNull()
    const p = await env.DB.prepare("select status, description from projects where name = 'brand-refresh'").first<{ status: string; description: string }>()
    expect(p).toMatchObject({ status: 'in_progress', description: 'New logo, colours and landing page for the 2027 launch.' })
  })

  it("lists only the top-level, live tasks in the project's tab", async () => {
    const token = await login('budi@arcbyte.dev')
    const tabs = (await (await api(token, '/tabs')).json()) as { kind: string; id: number; name: string }[]
    const tab = tabs.find((t) => t.name === 'brand-refresh')!
    const names = ((await (await api(token, `/tabs/project/${tab.id}/tasks`)).json()) as { name: string }[]).map((t) => t.name)
    expect(names).toHaveLength(6)
    expect(names).not.toContain('Write the hero copy')
    expect(names).not.toContain('Old mascot sketches')
  })
})
