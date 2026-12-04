import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A17: each submission's kind and review on the detail, the proof rule in
// edit (a reviewer's, not mid-review), and who reviews (0040).

const { statements, fixture } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string }[]>
const task = (slug: string) => f.tasks.find((t) => t.slug === slug)!.id
const send = async (who: string, method: string, path: string, body?: unknown) =>
  api(await login(`${who}@arcbyte.dev`), path, body === undefined ? { method } : { method, body: JSON.stringify(body) })

type Proof = { kind: string; author: { name: string }; review: { state: string; note: string | null; by: { name: string } | null } }
type Detail = { proofs: Proof[]; reviewers: { name: string }[] }
const detail = async (who: string, slug: string) => (await (await send(who, 'GET', `/tasks/${task(slug)}/detail`)).json()) as Detail
const ruleOf = (slug: string) => env.DB.prepare('select required_proof_type r from tasks where id = ?').bind(task(slug)).first<string | null>('r')

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

describe('submissions on the detail', () => {
  it('newest first: the second under review, the first declined with its note and reviewer', async () => {
    const { proofs } = await detail('budi', 'web-resubmitted')
    expect(proofs.map((p) => [p.kind, p.review.state])).toEqual([['link', 'pending'], ['link', 'declined']])
    expect(proofs[1].review.note).toContain('private')
    expect(proofs[1].review.by?.name).toBe('Ana')
    expect(proofs[0].review.by).toBeNull()
  })

  it('an approved one after the decision', async () => {
    expect((await send('mira', 'POST', `/tasks/${task('web-resubmitted')}/reviews`, { approve: true })).status).toBe(200)
    const { proofs } = await detail('budi', 'web-resubmitted')
    expect(proofs[0].review).toMatchObject({ state: 'approved', by: { name: 'Mira' } })
    expect(proofs[1].review.state).toBe('declined')
  })

  it('a link stands in for an Image proof until uploads (owner, 2026-12-04)', async () => {
    const res = await send('budi', 'PATCH', `/tasks/${task('web-needs-proof')}/status`, { status: 'review', proofUrl: 'https://drive.example.com/shot' })
    expect(res.status).toBe(200)
    const { proofs } = await detail('budi', 'web-needs-proof')
    expect(proofs[0]).toMatchObject({ kind: 'link', review: { state: 'pending' } })
  })
})

describe('who reviews, by name (0040)', () => {
  it('a project task: its creator, the PIC and the owner, once each', async () => {
    expect((await detail('budi', 'web-resubmitted')).reviewers.map((r) => r.name)).toEqual(['Ana', 'Mira'])
  })

  it('a division task: its creator and the division leads', async () => {
    expect((await detail('budi', 'tech-division-review')).reviewers.map((r) => r.name)).toEqual(['Ana', 'Citra'])
  })
})

describe('the proof rule in edit', () => {
  it('a reviewer changes it, and clears it', async () => {
    expect((await send('mira', 'PATCH', `/tasks/${task('web-in-progress')}`, { proofRule: 'image' })).status).toBe(200)
    expect(await ruleOf('web-in-progress')).toBe('image')
    expect((await send('ana', 'PATCH', `/tasks/${task('web-in-progress')}`, { proofRule: null })).status).toBe(200)
    expect(await ruleOf('web-in-progress')).toBeNull()
  })

  it('the assignee may send it unchanged, not change it', async () => {
    expect((await send('budi', 'PATCH', `/tasks/${task('web-needs-proof')}`, { name: 'Upload release shots', proofRule: 'image' })).status).toBe(200)
    expect((await send('budi', 'PATCH', `/tasks/${task('web-needs-proof')}`, { proofRule: 'link' })).status).toBe(403)
    expect(await ruleOf('web-needs-proof')).toBe('image')
  })

  it('not while the task is in review, and not to a bad value', async () => {
    expect((await send('mira', 'PATCH', `/tasks/${task('web-review')}`, { proofRule: 'file' })).status).toBe(409)
    expect((await send('mira', 'PATCH', `/tasks/${task('web-in-progress')}`, { proofRule: 'video' })).status).toBe(400)
  })

  it('logs the change', async () => {
    await send('mira', 'PATCH', `/tasks/${task('web-in-progress')}`, { proofRule: 'file' })
    const log = await env.DB.prepare("select changes from activity_logs where action = 'task.proof_rule_changed'").first<string>('changes')
    expect(JSON.parse(log!)).toEqual({ proofRule: [null, 'file'] })
  })
})
