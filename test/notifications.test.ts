import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { api, login } from './helpers'

let mira: string
beforeEach(async () => {
  mira = await login()
})

const send = (method: string, path: string, body: unknown, token = mira) => api(token, path, { method, body: JSON.stringify(body) })
const bell = async (token: string) => (await api(token, '/notifications')).json() as Promise<any[]>
const rows = async () =>
  (await env.DB.prepare('select type, notifiable_type, notifiable_id, data from notifications order by rowid').all<any>()).results.map((r) => ({
    ...r,
    data: JSON.parse(r.data),
  }))

describe('producers', () => {
  it('assigning a new task to someone else notifies them; assigning yourself does not', async () => {
    const task = (await (await send('POST', '/tabs/project/1/tasks', { name: 'Ship beta', priority: 2, assigneeId: 3 })).json()) as any
    await send('POST', '/tabs/project/1/tasks', { name: 'Mine', priority: 2, assigneeId: 1 })
    expect(await rows()).toEqual([
      { type: 'task_assigned', notifiable_type: 'user', notifiable_id: 3, data: { taskId: task.id, taskName: 'Ship beta', actorId: 1 } },
    ])
    const [n] = await bell(await login('budi@arcbyte.dev'))
    expect(n).toMatchObject({ text: 'Mira assigned you Ship beta', actor: { id: 1, name: 'Mira' }, readAt: null })
    expect(n.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('re-assigning on edit notifies the new assignee once', async () => {
    const ana = await login('ana@arcbyte.dev') // task 2's creator: only the creator or a reviewer reassigns
    await send('PATCH', '/tasks/2', { assigneeId: 4 }, ana)
    await send('PATCH', '/tasks/2', { assigneeId: 4, name: 'Port theme tokens again' }, ana)
    expect((await rows()).map((r) => [r.type, r.notifiable_id, r.data.actorId])).toEqual([['task_assigned', 4, 2]])
  })

  it('sending a task to review notifies every reviewer but the actor', async () => {
    await env.DB.prepare("update tasks set status = 'done' where parent_id in (5, 23)").run() // sub-tasks first (0028)
    await send('PATCH', '/tasks/5/status', { status: 'review', proofUrl: 'https://example.com/p' }) // tasko-web: reviewers are Mira (author) and Ana (person-in-charge)
    expect((await rows()).map((r) => [r.type, r.notifiable_id, r.data.taskId])).toEqual([['task_review_requested', 2, 5]])
    expect((await bell(await login('ana@arcbyte.dev')))[0].text).toBe('Mira sent Fix login redirect for review')

    await env.DB.prepare("update tasks set required_proof_type = 'file' where id = 23").run() // division-only: Ana is admin
    await env.DB.prepare("update division_members set role_type = 'supervisor' where user_id = 4").run()
    await send('PATCH', '/tasks/23/status', { status: 'review', proofUrl: 'https://example.com/p' })
    expect((await rows()).slice(1).map((r) => r.notifiable_id).sort()).toEqual([2, 4])
  })

  it('an author who left the project is no longer a reviewer to notify', async () => {
    await env.DB.batch([
      env.DB.prepare("update tasks set status = 'done' where parent_id = 5"), // sub-tasks first (0028)
      env.DB.prepare('update tasks set assignee_id = 3 where id = 5'), // Budi's now
      env.DB.prepare('delete from project_members where project_id = 2 and user_id = 1'), // Mira, tasko-web's author, leaves
    ])
    expect((await send('PATCH', '/tasks/5/status', { status: 'review', proofUrl: 'https://example.com/p' }, await login('budi@arcbyte.dev'))).status).toBe(200)
    expect((await rows()).map((r) => r.notifiable_id)).toEqual([2])
  })

  it('a review decision notifies the assignee', async () => {
    const ana = await login('ana@arcbyte.dev')
    await send('POST', '/tasks/7/reviews', { approve: false, reason: 'Needs tests' }, ana) // assigned to Budi
    expect(await rows()).toEqual([
      { type: 'task_reviewed', notifiable_type: 'user', notifiable_id: 3, data: { taskId: 7, taskName: 'Review PR #42', actorId: 2, approved: false } },
    ])
    expect((await bell(await login('budi@arcbyte.dev')))[0].text).toBe('Ana rejected Review PR #42')
    await send('POST', '/tasks/12/reviews', { approve: true }) // Mira reviews her own task: nobody to tell
    expect(await rows()).toHaveLength(1)
  })

  it('a new sub-task notifies the assignee it inherits', async () => {
    await send('POST', '/tasks/7/subtasks', { name: 'Check CI' }) // the parent is assigned to Budi
    expect((await rows()).map((r) => [r.type, r.notifiable_id, r.data.taskName])).toEqual([['task_assigned', 3, 'Check CI']])
  })

  it('a failed notification write does not fail the change', async () => {
    await env.DB.prepare('alter table notifications rename to notifications_off').run()
    try {
      expect((await send('POST', '/tabs/project/1/tasks', { name: 'Ship beta', priority: 2, assigneeId: 3 })).status).toBe(201)
    } finally {
      await env.DB.prepare('alter table notifications_off rename to notifications').run()
    }
    expect(await rows()).toEqual([])
  })

  it('a 409 review writes nothing', async () => {
    await send('POST', '/tasks/7/reviews', { approve: true })
    await send('POST', '/tasks/7/reviews', { approve: true }, await login('ana@arcbyte.dev'))
    expect(await rows()).toHaveLength(1)
  })
})

describe('the bell', () => {
  beforeEach(async () => {
    const ana = await login('ana@arcbyte.dev')
    await send('POST', '/tabs/project/1/tasks', { name: 'First', priority: 2, assigneeId: 1 }, ana)
    await env.DB.prepare("update notifications set created_at = datetime('now', '-1 hour')").run()
    await send('POST', '/tabs/project/1/tasks', { name: 'Second', priority: 2, assigneeId: 1 }, ana)
    await send('POST', '/tabs/project/1/tasks', { name: 'For Budi', priority: 2, assigneeId: 3 }, ana)
  })

  it('shows only the viewer’s notifications, newest first', async () => {
    expect((await bell(mira)).map((n) => n.text)).toEqual(['Ana assigned you Second', 'Ana assigned you First'])
  })

  it('marks one read, and refuses someone else’s', async () => {
    const [newest, older] = await bell(mira)
    expect((await api(mira, `/notifications/${newest.id}/read`, { method: 'POST' })).status).toBe(204)
    const after = await bell(mira)
    expect(after[0].readAt).toMatch(/Z$/)
    expect(after[1].readAt).toBeNull()
    const [budis] = await bell(await login('budi@arcbyte.dev'))
    expect((await api(mira, `/notifications/${budis.id}/read`, { method: 'POST' })).status).toBe(404)
    expect((await bell(await login('budi@arcbyte.dev')))[0].readAt, 'Budi’s stays unread').toBeNull()
    expect(older.readAt).toBeNull()
  })

  it('shows an unknown type, even an Object key, as the type itself', async () => {
    await env.DB.prepare(
      `insert into notifications (id, type, notifiable_type, notifiable_id, data, created_at, updated_at)
       values ('x', 'toString', 'user', 1, '{"actorId":2}', datetime('now', '+1 minute'), datetime('now'))`,
    ).run()
    expect((await bell(mira))[0].text).toBe('toString')
  })

  it('shows the newest 100', async () => {
    await env.DB.batch(
      Array.from({ length: 105 }, (_, i) =>
        env.DB.prepare(
          `insert into notifications (id, type, notifiable_type, notifiable_id, data, created_at, updated_at)
           values (?, 'task_assigned', 'user', 1, '{"actorId":2,"taskName":"t"}', datetime('now'), datetime('now'))`,
        ).bind(`n${i}`),
      ),
    )
    expect(await bell(mira)).toHaveLength(100)
  })

  it('marks all of the viewer’s read, and nobody else’s', async () => {
    expect((await api(mira, '/notifications/read-all', { method: 'POST' })).status).toBe(204)
    expect((await bell(mira)).every((n) => n.readAt)).toBe(true)
    expect((await bell(await login('budi@arcbyte.dev')))[0].readAt).toBeNull()
  })
})
