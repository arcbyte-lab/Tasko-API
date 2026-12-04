import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A15: a proof rule on create (0030), and who reviews (0040): a project
// task's creator, PIC or owner; a division task's creator, admins or
// supervisors. The first decision counts; self-review is allowed.

const id = (table: string, name: string) =>
  env.DB.prepare(`select id from ${table} where name = ?`).bind(name).first<number>('id') as Promise<number>
/** Logs in the seed user whose name starts with [who]. */
const as = async (who: string) =>
  login((await env.DB.prepare('select email from users where lower(name) like ?').bind(`${who}%`).first<string>('email'))!)
const send = async (who: string, method: string, path: string, body: unknown = {}) =>
  api(await as(who), path, { method, body: JSON.stringify(body) })

beforeEach(async () => {
  const { statements } = variantsSql(variants as unknown as Variants)
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

/** [who] creates a task in tab [path] for [assignee] with a link proof, who sends it to review. */
async function inReview(who: string, path: string, assignee: string) {
  const res = await send(who, 'POST', `${path}/tasks`, {
    name: 'Check it',
    priority: 2,
    assigneeId: (await env.DB.prepare('select id from users where lower(name) like ?').bind(`${assignee}%`).first<number>('id'))!,
    proofRule: 'link',
  })
  expect(res.status).toBe(201)
  const task = (await res.json()) as { id: number }
  expect((await send(assignee, 'PATCH', `/tasks/${task.id}/status`, { status: 'inProgress' })).status).toBe(200)
  expect((await send(assignee, 'PATCH', `/tasks/${task.id}/status`, { status: 'review', proofUrl: 'https://example.com/p' })).status).toBe(200)
  return task.id
}
const approve = (who: string, task: number) => send(who, 'POST', `/tasks/${task}/reviews`, { approve: true })

describe('create takes a proof rule', () => {
  it('stores image, file or link, and none', async () => {
    const web = await id('projects', 'tasko-web')
    for (const rule of ['image', 'file', 'link', null]) {
      const res = await send('mira', 'POST', `/tabs/project/${web}/tasks`, { name: `Proof ${rule}`, priority: 2, proofRule: rule })
      expect(res.status, String(rule)).toBe(201)
      const stored = await env.DB.prepare('select required_proof_type p, reviewer_id r from tasks where name = ?').bind(`Proof ${rule}`).first()
      expect(stored).toEqual({ p: rule, r: null })
    }
  })

  it('refuses a bad rule, and any rule on a private task', async () => {
    const web = await id('projects', 'tasko-web')
    expect((await send('mira', 'POST', `/tabs/project/${web}/tasks`, { name: 'x', priority: 2, proofRule: 'video' })).status).toBe(400)
    expect((await send('mira', 'POST', '/tabs/private/0/tasks', { name: 'x', priority: 2, proofRule: 'link' })).status).toBe(400)
  })
})

describe('who reviews (0040)', () => {
  it('a project task: its creator, even as a plain member', async () => {
    const task = await inReview('budi', `/tabs/project/${await id('projects', 'tasko-web')}`, 'rangga')
    expect((await approve('budi', task)).status).toBe(200)
  })

  it("a project task: the PIC or the owner; not a plain member, and not the project's creator who no longer owns it", async () => {
    const web = await id('projects', 'tasko-web')
    const task = await inReview('budi', `/tabs/project/${web}`, 'rangga')
    expect((await approve('dimas', task)).status, 'a viewer').toBe(403)
    // Dimas made the project, but Mira owns it now: only the owner counts.
    await env.DB.prepare('update projects set creator_id = ? where id = ?').bind(await id('users', 'Dimas'), web).run()
    expect((await approve('dimas', task)).status, 'the project creator').toBe(403)
    expect((await approve('mira', task)).status, 'the owner').toBe(200)

    const other = await inReview('budi', `/tabs/project/${web}`, 'rangga')
    expect((await approve('ana', other)).status, 'the PIC').toBe(200)
  })

  it('a division task: its creator, or an admin or supervisor; not a member', async () => {
    const tech = await id('divisions', 'tech')
    const first = await inReview('budi', `/tabs/division/${tech}`, 'mira')
    expect((await approve('rangga', first)).status, 'a member').toBe(403)
    expect((await approve('citra', first)).status, 'a supervisor').toBe(200)
    const second = await inReview('budi', `/tabs/division/${tech}`, 'mira')
    expect((await approve('budi', second)).status, 'the creator').toBe(200)
  })

  it('the first decision counts; self-review is allowed', async () => {
    const web = await id('projects', 'tasko-web')
    const task = await inReview('mira', `/tabs/project/${web}`, 'ana')
    expect((await approve('ana', task)).status, 'Ana is the PIC and the assignee').toBe(200)
    expect((await approve('mira', task)).status, 'already decided').toBe(409)
  })

  it('tells every reviewer a task is in review, the creator too, but not the sender', async () => {
    const web = await id('projects', 'tasko-web')
    await inReview('budi', `/tabs/project/${web}`, 'rangga')
    const told = await env.DB.prepare(
      "select u.name from notifications n join users u on u.id = n.notifiable_id where n.type = 'task_review_requested' and n.data like '%Check it%' order by u.name",
    ).all<{ name: string }>()
    expect(told.results.map((r) => r.name)).toEqual(['Ana', 'Budi', 'Mira'])
  })
})
