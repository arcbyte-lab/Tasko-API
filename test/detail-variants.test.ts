import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A16: the cases F5's task detail stands on.

const { statements, fixture } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string; [k: string]: unknown }[]>
const idOf = (slug: string) => f.tasks.find((t) => t.slug === slug)!.id

type Detail = {
  subtasks: { status: string; requiredProofType: string | null }[]
  comments: { author: { name: string }; body: string }[]
  proofs: { author: { name: string } }[]
  pendingExtension: string | null
}
const detail = async (who: string, slug: string) => {
  const res = await api(await login(`${who}@arcbyte.dev`), `/tasks/${idOf(slug)}/detail`)
  expect(res.status).toBe(200)
  return (await res.json()) as Detail
}

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

describe('detail variants (v2-A16)', () => {
  it('a task sent twice: the first declined with a note, the second under review', async () => {
    const d = await detail('budi', 'web-resubmitted')
    expect(d.proofs.map((p) => p.author.name)).toEqual(['Budi', 'Budi'])
    const review = await env.DB.prepare('select decision, reason from task_reviews where task_id = ?')
      .bind(idOf('web-resubmitted'))
      .first<{ decision: string; reason: string }>()
    expect(review).toEqual({ decision: 'rejected', reason: expect.stringContaining('private') })
  })

  it('the same task has a thread, oldest first', async () => {
    const d = await detail('budi', 'web-resubmitted')
    expect(d.comments.map((c) => c.author.name)).toEqual(['Ana', 'Budi', 'Mira'])
  })

  it('a pending extension request', async () => {
    expect((await detail('budi', 'web-extension')).pendingExtension).toBeTruthy()
  })

  it('a parent with a sub-task in every state, some needing proof', async () => {
    const d = await detail('budi', 'web-parent')
    expect(new Set(d.subtasks.map((s) => s.status))).toEqual(new Set(['waiting', 'inProgress', 'review', 'done']))
    expect(d.subtasks.some((s) => s.requiredProofType)).toBe(true)
    expect(d.subtasks.some((s) => !s.requiredProofType)).toBe(true)
  })

  it('exports them to the fixture with integer references', () => {
    expect(f.proofs.every((p) => p.task === idOf('web-resubmitted'))).toBe(true)
    expect(f.comments.filter((c) => c.task === idOf('web-resubmitted'))).toHaveLength(3)
    expect(f.extensionRequests[0].task).toBe(idOf('web-extension'))
    expect(f.reviews[0].reviewer).toBe(f.users.find((u) => u.slug === 'ana')!.id)
  })
})
