import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A14 (0029): Duplicate, Cancel, read-only, Reopen, on the seed's
// brand-refresh: Ana owner (tech admin), Citra PIC (tech supervisor), Budi
// member, Dimas viewer. Its live tasks: six top-level and two sub-tasks.

let brand: number
const user = (name: string) => env.DB.prepare('select id from users where name = ?').bind(name).first<number>('id')
const taskId = (name: string, project = brand) =>
  env.DB.prepare('select id from tasks where name = ? and project_id = ?').bind(name, project).first<number>('id')

beforeEach(async () => {
  const { statements } = variantsSql(variants as unknown as Variants)
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
  brand = (await env.DB.prepare("select id from projects where name = 'brand-refresh'").first<number>('id'))!
})

const as = (who: string) => login(`${who}@arcbyte.dev`)
const post = async (who: string, path: string, body: unknown = {}) => api(await as(who), path, { method: 'POST', body: JSON.stringify(body) })
const send = async (who: string, method: string, path: string, body: unknown = {}) =>
  api(await as(who), path, { method, body: JSON.stringify(body) })
const clone = (who: string, copy: string, extra: Record<string, unknown> = {}) =>
  post(who, `/projects/${brand}/clone`, { name: 'brand-refresh (copy)', copy, ...extra })

async function copyOf(res: Response) {
  expect(res.status).toBe(201)
  const { id } = (await res.json()) as { id: number }
  const tasks = await env.DB.prepare(
    `select t.name, t.status, t.due_date, t.assignee_id, t.reviewer_id, t.required_proof_type, p.name parent
     from tasks t left join tasks p on p.id = t.parent_id where t.project_id = ? order by t.id`,
  ).bind(id).all<Record<string, unknown>>()
  const members = await env.DB.prepare('select u.name, m.role from project_members m join users u on u.id = m.user_id where m.project_id = ? order by u.name')
    .bind(id)
    .all<{ name: string; role: string }>()
  return { id, tasks: tasks.results, members: Object.fromEntries(members.results.map((m) => [m.name, m.role])) }
}

describe('POST /projects/:id/clone', () => {
  it('tasks only: live tasks, fresh, sub-tasks under their parent; only the cloner', async () => {
    const { tasks, members } = await copyOf(await clone('citra', 'tasks', { description: 'Again.', dueDate: '2027-02-01' }))
    expect(members).toEqual({ Citra: 'owner' })
    expect(tasks.map((t) => t.name)).toEqual([
      'Draft the logo brief', 'Pick a type face', 'Collect brand references', 'Approve the colour palette', 'Audit the old brand',
      'Build the landing page', 'Write the hero copy', 'Set up the page template',
    ])
    for (const t of tasks) expect(t, t.name as string).toMatchObject({ status: 'waiting', due_date: null, assignee_id: null, reviewer_id: null })
    expect(tasks.filter((t) => t.parent).map((t) => t.parent)).toEqual(['Build the landing page', 'Build the landing page'])
    expect(tasks.find((t) => t.name === 'Approve the colour palette')!.required_proof_type).toBe('image')
    const p = await env.DB.prepare("select status, description, due_date, creator_id from projects where name = 'brand-refresh (copy)'").first()
    expect(p).toEqual({ status: 'planning', description: 'Again.', due_date: '2027-02-01', creator_id: await user('Citra') })
  })

  it('tasks and team: members and roles too, the old owner as a member; tasks unassigned', async () => {
    const { tasks, members, id } = await copyOf(await clone('citra', 'team'))
    expect(members).toEqual({ Ana: 'member', Budi: 'member', Citra: 'owner', Dimas: 'viewer' })
    expect(tasks.every((t) => t.assignee_id === null)).toBe(true)
    const told = await env.DB.prepare("select count(*) n from notifications where type = 'project_member_added' and data like ?").bind(`%"projectId":${id},%`).first('n')
    expect(told).toBe(3)
  })

  it('tasks, team and assignees: assignees who are members stay; no reviewer is copied (0040)', async () => {
    const { tasks } = await copyOf(await clone('citra', 'assignees'))
    const review = tasks.find((t) => t.name === 'Approve the colour palette')!
    expect(review).toMatchObject({ assignee_id: await user('Budi'), reviewer_id: null, status: 'waiting' })
    expect(tasks.find((t) => t.name === 'Pick a type face')!.assignee_id).toBeNull()
  })

  it('refuses a non-lead, a non-member and a bad body', async () => {
    expect((await clone('budi', 'tasks')).status).toBe(403)
    expect((await clone('mira', 'tasks')).status).toBe(403)
    expect((await clone('citra', 'everything')).status).toBe(400)
    expect((await post('citra', `/projects/${brand}/clone`, { name: '  ', copy: 'tasks' })).status).toBe(400)
  })
})

describe('cancel, read-only, reopen', () => {
  it('only the owner cancels, once; it leaves /tabs', async () => {
    expect((await post('citra', `/projects/${brand}/cancel`)).status).toBe(403)
    const res = await post('ana', `/projects/${brand}/cancel`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: brand, status: 'cancelled' })
    expect((await post('ana', `/projects/${brand}/cancel`)).status).toBe(409)
    const tabs = (await (await api(await as('ana'), '/tabs')).json()) as { name: string }[]
    expect(tabs.map((t) => t.name)).not.toContain('brand-refresh')
    // Open tasks keep their status.
    expect(await env.DB.prepare('select status from tasks where id = ?').bind(await taskId('Collect brand references')).first('status')).toBe('in_progress')
  })

  it('refuses every write to the cancelled project and its tasks; reads still answer', async () => {
    await post('ana', `/projects/${brand}/cancel`)
    const inProgress = (await taskId('Collect brand references'))!
    const parent = (await taskId('Build the landing page'))!
    const sub = (await taskId('Write the hero copy'))!
    const writes: [string, string, string, unknown][] = [
      ['budi', 'PATCH', `/tasks/${inProgress}/status`, { status: 'done' }],
      ['ana', 'PATCH', `/tasks/${inProgress}`, { name: 'x' }],
      ['budi', 'POST', `/tasks/${inProgress}/comments`, { body: 'hello' }],
      ['ana', 'POST', `/tasks/${parent}/subtasks`, { name: 'x' }],
      ['ana', 'PATCH', `/tasks/${parent}/subtasks/${sub}`, { name: 'x' }],
      ['ana', 'DELETE', `/tasks/${parent}/subtasks/${sub}`, {}],
      ['ana', 'POST', `/tasks/${inProgress}/archive`, {}],
      ['citra', 'POST', `/tasks/${await taskId('Approve the colour palette')}/reviews`, { approve: true }],
      ['budi', 'POST', `/tasks/${inProgress}/deadline-requests`, { newDue: '2027-01-01', reason: 'x' }],
      ['ana', 'POST', `/tabs/project/${brand}/tasks`, { name: 'x', priority: 'medium' }],
      ['ana', 'PATCH', `/projects/${brand}`, { name: 'x' }],
      ['ana', 'POST', `/projects/${brand}/members`, { userId: (await user('Gita'))! }],
      ['ana', 'PATCH', `/projects/${brand}/members/${await user('Budi')}`, { role: 'viewer' }],
      ['ana', 'DELETE', `/projects/${brand}/members/${await user('Budi')}`, {}],
      ['budi', 'DELETE', `/projects/${brand}/members/${await user('Budi')}`, {}],
    ]
    for (const [who, method, path, body] of writes) {
      expect((await send(who, method, path, body)).status, `${method} ${path}`).toBe(409)
    }
    expect((await api(await as('dimas'), `/projects/${brand}`)).status).toBe(200)
    expect((await api(await as('budi'), `/tasks/${inProgress}`)).status).toBe(200)
  }, 20_000) // fifteen writes, each logging in: slow when the suite runs in parallel

  it('only the owner reopens, and only a cancelled project; it is in progress again', async () => {
    expect((await post('ana', `/projects/${brand}/reopen`)).status).toBe(409)
    await post('ana', `/projects/${brand}/cancel`)
    expect((await post('citra', `/projects/${brand}/reopen`)).status).toBe(403)
    expect(await (await post('ana', `/projects/${brand}/reopen`)).json()).toEqual({ id: brand, status: 'in_progress' })
    expect((await send('ana', 'PATCH', `/projects/${brand}`, { name: 'Brand' })).status).toBe(200)
    const actions = await env.DB.prepare("select action from activity_logs where action like 'project.%' order by id").all<{ action: string }>()
    expect(actions.results.map((a) => a.action)).toEqual(['project.cancelled', 'project.reopened', 'project.updated'])
  })
})
