import { describe, expect, it } from 'vitest'
import variants from '../seed/variants.json'

// v2-A2: the seed base parses, its references hold, and it covers every case
// the shared screens draw. Features add cases later (plan rule 9).

type Row = { id: string; why: string; [k: string]: unknown }
const v = variants as unknown as Record<string, Row[]>
const kinds = ['users', 'divisions', 'divisionMembers', 'projects', 'projectMembers', 'tasks', 'personalTasks']
const all = kinds.flatMap((k) => v[k].map((row) => ({ kind: k, row })))
const ids = (kind: string) => new Set(v[kind].map((r) => r.id))
const values = (kind: string, field: string) => new Set(v[kind].map((r) => r[field]))

describe('seed/variants.json', () => {
  it('gives every entry a unique id and a reason', () => {
    const seen = all.map(({ row }) => row.id)
    expect(new Set(seen).size).toBe(seen.length)
    for (const { kind, row } of all) {
      expect(row.id, kind).toMatch(/^[a-z0-9-]+$/)
      expect(row.why, `${kind} ${row.id}`).toBeTruthy()
    }
  })

  it('points every reference at an entry of the right kind', () => {
    const refs: Record<string, [string, string][]> = {
      divisionMembers: [['user', 'users'], ['division', 'divisions']],
      projects: [['division', 'divisions'], ['creator', 'users']],
      projectMembers: [['user', 'users'], ['project', 'projects']],
      tasks: [['division', 'divisions'], ['project', 'projects'], ['creator', 'users'], ['assignee', 'users'], ['reviewer', 'users']],
      personalTasks: [['owner', 'users']],
    }
    for (const [kind, fields] of Object.entries(refs)) {
      for (const row of v[kind]) {
        for (const [field, target] of fields) {
          if (row[field] === undefined) continue
          expect(ids(target).has(row[field] as string), `${row.id}.${field} = ${row[field]}`).toBe(true)
        }
      }
    }
  })

  it('keeps a project task inside its project’s division', () => {
    const divisionOf = new Map(v.projects.map((p) => [p.id, p.division]))
    for (const t of v.tasks.filter((t) => t.project)) {
      expect(t.division, t.id).toBe(divisionOf.get(t.project as string))
    }
  })

  it('covers every role, project status and task status', () => {
    expect(values('divisionMembers', 'role')).toEqual(new Set(['admin', 'supervisor', 'member', 'viewer']))
    expect(values('projectMembers', 'role')).toEqual(new Set(['owner', 'person-in-charge', 'member', 'viewer']))
    expect(values('projects', 'status')).toEqual(new Set(['planning', 'in_progress', 'completed', 'cancelled']))
    expect(values('tasks', 'status')).toEqual(new Set(['waiting', 'in_progress', 'review', 'done']))
    expect(values('personalTasks', 'status')).toEqual(new Set(['todo', 'in_progress', 'done']))
  })

  it('gives each project exactly one owner (0023)', () => {
    for (const p of v.projects) {
      const owners = v.projectMembers.filter((m) => m.project === p.id && m.role === 'owner')
      expect(owners.length, p.id).toBe(1)
    }
  })

  it('names a reviewer exactly when a task needs proof (0036)', () => {
    for (const t of v.tasks) expect(Boolean(t.reviewer), t.id).toBe(Boolean(t.proofRule))
    expect(v.tasks.some((t) => t.reviewer && t.reviewer === t.assignee), 'a self-review').toBe(true)
  })

  it('has the edge cases the base promises', () => {
    const inAProject = values('projectMembers', 'user')
    const divisionMembers = values('divisionMembers', 'user')
    expect(v.users.some((u) => divisionMembers.has(u.id) && !inAProject.has(u.id)), 'a user in no project').toBe(true)
    expect(v.users.some((u) => u.mustChangePassword), 'must change password').toBe(true)
    expect(v.tasks.some((t) => !t.assignee), 'a task with no assignee').toBe(true)
    expect(v.projects.some((p) => !v.tasks.some((t) => t.project === p.id)), 'an empty project').toBe(true)
    expect(v.divisions.some((d) => !v.projects.some((p) => p.division === d.id) && !v.tasks.some((t) => t.division === d.id)), 'an empty division').toBe(true)
    expect(v.tasks.some((t) => (t.name as string).length > 80 && ((t.description as string) ?? '').length > 200), 'a long title and note').toBe(true)
  })
})
