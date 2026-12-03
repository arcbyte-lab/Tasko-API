import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { api, login } from './helpers'

// A19 (arcbyte decision 0028). Task 5, "Fix login redirect", is in tasko-web: Ana (person-in-charge,
// so a reviewer) created it, Mira is its assignee. Its sub-tasks: 20 done, 21 and 22 waiting, all Mira's.
// Budi and Citra are plain members of tasko-web: not its editors.
let mira: string, ana: string, budi: string

beforeEach(async () => {
  ;[mira, ana, budi] = await Promise.all([login(), login('ana@arcbyte.dev'), login('budi@arcbyte.dev')])
})

const send = (token: string, method: string, path: string, body?: unknown) =>
  api(token, path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const row = (sql: string) => env.DB.prepare(sql).first<any>()
const cancelWeb = () => env.DB.prepare("update projects set status = 'cancelled' where id = 2").run()

describe('add', () => {
  it('the parent’s creator, assignee or reviewer adds one, with an assignee or the parent’s', async () => {
    const mine = await send(mira, 'POST', '/tasks/5/subtasks', { name: 'Check Safari 17' })
    expect(mine.status).toBe(201)
    expect(await mine.json()).toMatchObject({ name: 'Check Safari 17', parentId: 5, assigneeId: 1, status: 'waiting' })

    const budis = await send(ana, 'POST', '/tasks/5/subtasks', { name: 'Ask QA', assigneeId: 3 })
    expect(budis.status).toBe(201)
    expect(((await budis.json()) as any).assigneeId).toBe(3)
  })

  it('a member who is not an editor may not', async () => {
    expect((await send(budi, 'POST', '/tasks/5/subtasks', { name: 'x' })).status).toBe(403)
  })

  it('an assignee from outside the tab is a 422', async () => {
    await env.DB.prepare('delete from project_members where project_id = 2 and user_id = 7').run() // Fajar leaves tasko-web
    expect((await send(mira, 'POST', '/tasks/5/subtasks', { name: 'x', assigneeId: 7 })).status).toBe(422)
  })
})

describe('edit and delete', () => {
  it('renames and reassigns, notifying the new assignee', async () => {
    const res = await send(ana, 'PATCH', '/tasks/5/subtasks/21', { name: 'Keep the return URL', assigneeId: 3 })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 21, name: 'Keep the return URL', assigneeId: 3 })
    expect(await row("select notifiable_id from notifications where type = 'task_assigned' order by id desc")).toEqual({ notifiable_id: 3 })
    expect(await row("select action from activity_logs order by id desc")).toEqual({ action: 'subtask.changed' })
  })

  it('a non-editor may not; another task’s sub-task is a 404; nothing to change is a 400', async () => {
    expect((await send(budi, 'PATCH', '/tasks/5/subtasks/21', { name: 'x' })).status).toBe(403)
    expect((await send(mira, 'PATCH', '/tasks/6/subtasks/21', { name: 'x' })).status).toBe(404)
    expect((await send(mira, 'PATCH', '/tasks/5/subtasks/21', {})).status).toBe(400)
  })

  it('delete archives it: gone from detail, and no longer holding the parent back', async () => {
    expect((await send(budi, 'DELETE', '/tasks/5/subtasks/21')).status).toBe(403)
    expect((await send(mira, 'DELETE', '/tasks/5/subtasks/21')).status).toBe(204)
    expect((await row('select cancelled_date from tasks where id = 21')).cancelled_date).not.toBeNull()
    const detail = (await (await api(mira, '/tasks/5/detail')).json()) as any
    expect(detail.subtasks.map((t: any) => t.id)).toEqual([20, 22])
    expect((await send(mira, 'DELETE', '/tasks/5/subtasks/21')).status).toBe(404)

    await send(mira, 'DELETE', '/tasks/5/subtasks/22')
    expect((await send(mira, 'PATCH', '/tasks/5/status', { status: 'review', proofUrl: 'https://example.com/p' })).status).toBe(200)
  })
})

describe('tick', () => {
  it('the sub-task’s assignee ticks it, through the status route', async () => {
    const res = await send(mira, 'PATCH', '/tasks/21/status', { status: 'done' })
    expect(res.status).toBe(200)
    expect(((await res.json()) as any).status).toBe('done')
  })

  it('so may the parent’s editors, but not other members', async () => {
    await env.DB.prepare('update tasks set assignee_id = 3 where id = 21').run() // Budi's sub-task now
    expect((await send(ana, 'PATCH', '/tasks/21/status', { status: 'done' })).status).toBe(200) // creator and reviewer
    await env.DB.prepare('update tasks set assignee_id = 4 where id = 22').run() // Citra's
    expect((await send(budi, 'PATCH', '/tasks/22/status', { status: 'done' })).status).toBe(403)
  })

  it('a sub-task follows the full task rules: one that needs a proof goes to review', async () => {
    await env.DB.prepare("update tasks set required_proof_type = 'image' where id = 21").run()
    expect((await send(mira, 'PATCH', '/tasks/21/status', { status: 'done' })).status).toBe(422)
    expect((await send(mira, 'PATCH', '/tasks/21/status', { status: 'review', proofUrl: 'https://example.com/p' })).status).toBe(200)
  })
})

describe('the parent gate', () => {
  it('no review or done while a sub-task is open; fine once they are done', async () => {
    const review = { status: 'review', proofUrl: 'https://example.com/p' }
    const blocked = await send(mira, 'PATCH', '/tasks/5/status', review)
    expect(blocked.status).toBe(409)
    expect(await blocked.text()).toBe('Finish its sub-tasks first')

    await env.DB.prepare("update tasks set status = 'done' where parent_id = 5").run()
    expect((await send(mira, 'PATCH', '/tasks/5/status', review)).status).toBe(200)
  })

  it('a reviewer cannot approve it either while one is open', async () => {
    await env.DB.prepare("update tasks set status = 'review' where id = 5").run()
    expect((await send(ana, 'POST', '/tasks/5/reviews', { approve: true })).status).toBe(409)
    expect((await send(ana, 'POST', '/tasks/5/reviews', { approve: false, reason: 'not yet' })).status).toBe(200)
  })

  it('holds for personal tasks too', async () => {
    expect((await send(mira, 'PATCH', '/personal-tasks/1/status', { status: 'done' })).status).toBe(409)
    expect((await send(mira, 'PATCH', '/personal-tasks/8/status', { status: 'done' })).status).toBe(200)
    expect((await send(mira, 'PATCH', '/personal-tasks/1/status', { status: 'done' })).status).toBe(200)
  })
})

describe('a cancelled project (0029)', () => {
  it('refuses adding, editing, deleting and ticking its sub-tasks', async () => {
    await cancelWeb()
    expect((await send(mira, 'POST', '/tasks/5/subtasks', { name: 'x' })).status).toBe(409)
    expect((await send(mira, 'PATCH', '/tasks/5/subtasks/21', { name: 'x' })).status).toBe(409)
    expect((await send(mira, 'DELETE', '/tasks/5/subtasks/21')).status).toBe(409)
    expect((await send(mira, 'PATCH', '/tasks/21/status', { status: 'done' })).status).toBe(409)
  })
})

describe('personal sub-tasks', () => {
  it('their owner renames and deletes them; nobody else finds them', async () => {
    const res = await send(mira, 'PATCH', '/personal-tasks/1/subtasks/8', { name: 'Point DNS at Cloudflare' })
    expect(await res.json()).toMatchObject({ id: 8, name: 'Point DNS at Cloudflare' })
    expect((await send(ana, 'PATCH', '/personal-tasks/1/subtasks/8', { name: 'x' })).status).toBe(404)
    expect((await send(mira, 'DELETE', '/personal-tasks/1/subtasks/8')).status).toBe(204)
    expect(await row('select id from personal_tasks where id = 8')).toBeNull()
    expect((await send(mira, 'DELETE', '/personal-tasks/2/subtasks/7')).status).toBe(404)
  })
})

it('detail returns each sub-task with its status, assignee and proof rule', async () => {
  await env.DB.prepare("update tasks set required_proof_type = 'image', assignee_id = 3 where id = 22").run()
  const detail = (await (await api(mira, '/tasks/5/detail')).json()) as any
  expect(detail.subtasks).toEqual([
    expect.objectContaining({ id: 20, status: 'done', assigneeId: 1, requiredProofType: null }),
    expect.objectContaining({ id: 21, status: 'waiting', assigneeId: 1 }),
    expect.objectContaining({ id: 22, status: 'waiting', assigneeId: 3, requiredProofType: 'image' }),
  ])
})
