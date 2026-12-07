import { describe, expect, it } from 'vitest'
import variants from '../seed/variants.json'

// v2-A2: the seed base parses, its references hold, and it covers every case
// the shared screens draw. Features add cases later (plan rule 9).

type Row = { id: string; why: string; [k: string]: unknown }
const v = variants as unknown as Record<string, Row[]>
const kinds = ['users', 'divisions', 'divisionMembers', 'projects', 'projectMembers', 'tasks', 'personalTasks', 'notifications', 'proofs', 'reviews', 'extensionRequests', 'comments', 'reads', 'attachments', 'recurring']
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
      tasks: [['division', 'divisions'], ['project', 'projects'], ['creator', 'users'], ['assignee', 'users'], ['reviewer', 'users'], ['recurring', 'recurring']],
      recurring: [['division', 'divisions'], ['creator', 'users'], ['assignee', 'users']],
      personalTasks: [['owner', 'users']],
      notifications: [['user', 'users'], ['actor', 'users'], ['task', 'tasks'], ['project', 'projects']],
      proofs: [['task', 'tasks'], ['user', 'users']],
      reviews: [['task', 'tasks'], ['reviewer', 'users']],
      extensionRequests: [['task', 'tasks'], ['requester', 'users']],
      comments: [['task', 'tasks'], ['user', 'users']],
      reads: [['user', 'users'], ['task', 'tasks']],
      attachments: [['task', 'tasks'], ['user', 'users']],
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

  it('puts each user in exactly one division (0039)', () => {
    for (const u of v.users) {
      expect(v.divisionMembers.filter((m) => m.user === u.id).length, u.id).toBe(1)
    }
  })

  it('gives each project exactly one owner (0023)', () => {
    for (const p of v.projects) {
      const owners = v.projectMembers.filter((m) => m.project === p.id && m.role === 'owner')
      expect(owners.length, p.id).toBe(1)
    }
  })

  it('names no reviewer: who reviews follows the roles (0040)', () => {
    expect(v.tasks.some((t) => 'reviewer' in t)).toBe(false)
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

// v2-A6: the cases Home and My Workbench draw for Mira, by the app's own rules
// (Tasko-Flutter task_rules: markOf, dayGroup, countWorkload). Today is day 0.
describe('home cases for Mira (v2-A6)', () => {
  const mira = 'mira'
  const inDivisions = new Set(v.divisionMembers.filter((m) => m.user === mira).map((m) => m.division))
  const inProjects = new Set(v.projectMembers.filter((m) => m.user === mira).map((m) => m.project))
  const cancelled = new Set(v.projects.filter((p) => p.status === 'cancelled').map((p) => p.id))
  // All Tasks (0033): every division and project task she can see; a cancelled project leaves home (0029).
  const seen = v.tasks.filter((t) =>
    t.project ? inProjects.has(t.project as string) && !cancelled.has(t.project as string) : inDivisions.has(t.division as string),
  )
  const open = (t: Row) => t.status === 'waiting' || t.status === 'in_progress'
  const due = (t: Row) => t.dueInDays as number | undefined

  it('rings: a past day overdue + review + done, today open + review + done, review only, done only, a busy day', () => {
    const mark = (t: Row) =>
      t.status === 'done' ? 'done' : t.status === 'review' ? 'review' : (due(t) as number) < 0 ? 'overdue' : 'open'
    const days = new Map<number, Set<string>>()
    for (const t of seen.filter((t) => due(t) !== undefined)) {
      if (!days.has(due(t)!)) days.set(due(t)!, new Set())
      days.get(due(t)!)!.add(mark(t))
    }
    const has = (want: string[], past?: boolean) =>
      [...days].some(([d, m]) => (past === undefined || d < 0 === past) && m.size === want.length && want.every((k) => m.has(k)))
    expect(has(['overdue', 'review', 'done'], true), 'past mix').toBe(true)
    expect([...(days.get(0) ?? [])].sort(), 'today').toEqual(['done', 'open', 'review'])
    expect(has(['review']), 'review only').toBe(true)
    expect(has(['done']), 'done only').toBe(true)
    const openOn = (d: number) => seen.filter((t) => due(t) === d && open(t)).length
    expect([...days.keys()].some((d) => openOn(d) >= 4), 'a day with 4+ open tasks').toBe(true)
  })

  it('a task in every list group, and done ones for Completed', () => {
    expect(seen.some((t) => open(t) && (due(t) ?? 0) < 0), 'OVERDUE').toBe(true)
    expect(seen.some((t) => t.status !== 'done' && due(t) === 0), 'TODAY').toBe(true)
    expect(seen.some((t) => t.status !== 'done' && due(t) === 1), 'TOMORROW').toBe(true)
    expect(seen.some((t) => t.status !== 'done' && (due(t) ?? 0) > 1), 'LATER').toBe(true)
    expect(seen.some((t) => t.status !== 'done' && due(t) === undefined), 'NO DATE').toBe(true)
    expect(seen.filter((t) => t.status === 'done').length, 'Completed').toBeGreaterThanOrEqual(2)
  })

  it('each of Mira’s four workbench counts has a task (0018)', () => {
    const mine = seen.filter((t) => t.assignee === mira)
    expect(mine.some((t) => t.status === 'in_progress'), 'in progress').toBe(true)
    expect(seen.some((t) => t.status === 'review' && t.creator === mira && t.assignee !== mira), 'to review').toBe(true)
    expect(mine.some((t) => open(t) && (due(t) === 0 || due(t) === 1)), 'due soon').toBe(true)
    expect(mine.some((t) => open(t) && (due(t) ?? 0) < 0), 'overdue').toBe(true)
  })

  it('Mira’s notifications: every type, read and unread, today and earlier (0038)', () => {
    const hers = v.notifications.filter((n) => n.user === mira)
    expect(new Set(hers.map((n) => n.type))).toEqual(
      new Set(['task_assigned', 'task_review_requested', 'task_reviewed', 'project_member_added']),
    )
    expect(hers.some((n) => n.read) && hers.some((n) => !n.read), 'read and unread').toBe(true)
    expect(hers.some((n) => (n.hoursAgo as number) < 24) && hers.some((n) => (n.hoursAgo as number) >= 24), 'today and earlier').toBe(true)
    for (const n of hers) expect(Boolean(n.task) !== Boolean(n.project), `${n.id} points at one thing`).toBe(true)
  })
})

describe('recurring schedules (F8, 0024)', () => {
  const occurrences = (id: string) => v.tasks.filter((t) => t.recurring === id)
  const leads = new Set(v.divisionMembers.filter((m) => m.role === 'admin' || m.role === 'supervisor').map((m) => `${m.division}/${m.user}`))
  const member = new Set(v.divisionMembers.map((m) => `${m.division}/${m.user}`))

  it('has a schedule in every state the frames draw', () => {
    const r = v.recurring
    const active = r.filter((s) => s.status === 'Active' && occurrences(s.id).length)
    expect(active.some((s) => occurrences(s.id).length >= 5 && !s.endsOnInDays && !s.endsAfter), 'never ends, 5 tasks').toBe(true)
    expect(active.some((s) => (s.every as number) > 1 && s.frequency === 'weekly'), 'every 2 weeks').toBe(true)
    expect(active.some((s) => s.endsAfter), 'after N').toBe(true)
    expect(active.some((s) => (s.endsOnInDays as number) > 0), 'until a date').toBe(true)
    expect(r.some((s) => s.status === 'Active' && !occurrences(s.id).length && (s.nextRunInDays as number) > 0), 'not started').toBe(true)
    expect(r.some((s) => s.status === 'Ended'), 'ended').toBe(true)
    expect(r.some((s) => s.status === 'Paused' && s.pausedDaysAgo !== undefined), 'paused').toBe(true)
    expect(new Set(r.map((s) => s.division)).size, 'more than one division').toBeGreaterThan(1)
  })

  it("gives occurrences every status: done, done late, overdue and open", () => {
    const occ = v.tasks.filter((t) => t.recurring)
    expect(occ.some((t) => t.status === 'done' && (t.completedDaysAgo as number) < -(t.dueInDays as number)), 'done late').toBe(true)
    expect(occ.some((t) => t.status !== 'done' && (t.dueInDays as number) < 0), 'overdue').toBe(true)
    expect(occ.some((t) => t.status !== 'done' && (t.dueInDays as number) >= 0), 'open').toBe(true)
  })

  it("keeps each schedule a lead's, in its division, with its occurrences matching it", () => {
    for (const s of v.recurring) {
      expect(leads.has(`${s.division}/${s.creator}`), `${s.id}: made by a lead (0012)`).toBe(true)
      if (s.assignee) expect(member.has(`${s.division}/${s.assignee}`), `${s.id}: assignee in the division`).toBe(true)
      if (s.endsAfter) expect(occurrences(s.id).length, s.id).toBeLessThan(s.endsAfter as number)
      for (const t of occurrences(s.id)) {
        expect([t.division, t.name, t.creator, t.assignee, t.project, t.parent], t.id).toEqual([s.division, s.name, s.creator, s.assignee, undefined, undefined])
      }
    }
  })
})
