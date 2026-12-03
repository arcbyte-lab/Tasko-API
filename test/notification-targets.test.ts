import { env } from 'cloudflare:workers'
import { beforeEach, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A8: a notification says what it points at (0038), on the seed variants.

const { statements, fixture } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string }[]>
const idOf = (kind: string, slug: string) => f[kind].find((r) => r.slug === slug)!.id

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

type Row = { id: string; taskId: number | null; projectId: number | null }
const mine = async () => (await (await api(await login('mira@arcbyte.dev'), '/notifications')).json()) as Row[]

it('a task notification carries its task, a project one its project', async () => {
  const targets = Object.fromEntries((await mine()).map((n) => [n.id, [n.taskId, n.projectId]]))
  expect(targets).toEqual({
    'n-assigned': [idOf('tasks', 'web-tomorrow'), null],
    'n-review-requested': [idOf('tasks', 'web-to-review'), null],
    'n-yesterday': [idOf('tasks', 'web-in-progress'), null],
    'n-reviewed': [idOf('tasks', 'web-done'), null],
    'n-added': [null, idOf('projects', 'tasko-app')],
  })
})

it('an unknown type points at nothing', async () => {
  await env.DB.prepare(
    `insert into notifications (id, type, notifiable_type, notifiable_id, data, created_at, updated_at)
     values ('n-odd', 'something_new', 'user', ?, ?, datetime('now'), datetime('now'))`,
  )
    .bind(idOf('users', 'mira'), JSON.stringify({ actorId: idOf('users', 'ana'), taskId: 1, projectId: 1 }))
    .run()
  const odd = (await mine()).find((n) => n.id === 'n-odd')!
  expect([odd.taskId, odd.projectId]).toEqual([null, null])
})
