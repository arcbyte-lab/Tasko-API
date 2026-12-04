import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A19: the cases F6's Discussion stands on, as Mira sees them.

const { statements, fixture } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string; [k: string]: unknown }[]>

type Row = { name: string; code: string; tab: { kind: string; name: string }; last: { author: { name: string }; body: string }; unread: number }
const list = async (q = '') => {
  const res = await api(await login('mira@arcbyte.dev'), `/discussions${q ? `?q=${encodeURIComponent(q)}` : ''}`)
  expect(res.status).toBe(200)
  return (await res.json()) as { unread: number; discussions: Row[] }
}
const row = (l: { discussions: Row[] }, name: string) => l.discussions.find((d) => d.name.startsWith(name))!

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

describe('discussion variants (v2-A19)', () => {
  it('Mira’s threads, newest last comment first, two of them unread', async () => {
    const l = await list()
    expect(l.discussions.map((d) => d.name)).toEqual([
      'Publish the changelog',
      'Reply to the design review',
      'Fix the broken sign-up link',
      expect.stringMatching(/^Reconcile the onboarding/),
      'Renew SSL certificate',
      'Migrate CMS users',
    ])
    expect(l.unread).toBe(2)
    expect(row(l, 'Reply to the design review').unread).toBe(2)
    expect(row(l, 'Fix the broken sign-up link').unread).toBe(1)
  })

  it('her own last word, a long comment, a division task and the cancelled project', async () => {
    const l = await list()
    expect(row(l, 'Publish the changelog').last.author.name).toBe('Mira')
    expect(row(l, 'Reconcile').last.body.length).toBeGreaterThan(150)
    expect(row(l, 'Renew SSL certificate').tab.kind).toBe('division')
    expect(row(l, 'Migrate CMS users')).toMatchObject({ tab: { name: 'legacy-cms' }, unread: 0 })
  })

  it('a thread over several days', async () => {
    const days = await env.DB.prepare(
      `select count(distinct date(c.created_at, '+7 hours')) n from comments c join tasks t on t.id = c.task_id where t.name = 'Fix the broken sign-up link'`,
    ).first<number>('n')
    expect(days).toBeGreaterThan(1)
  })

  it('search narrows by name or code', async () => {
    expect((await list('sign-up')).discussions.map((d) => d.name)).toEqual(['Fix the broken sign-up link'])
    const code = (await list()).discussions[0].code
    expect((await list(code)).discussions).toHaveLength(1)
  })

  it('exports the reads to the fixture with integer references', () => {
    const r = f.reads.find((x) => x.slug === 'rd-overdue')!
    expect(r.user).toBe(f.users.find((u) => u.slug === 'mira')!.id)
    expect(r.task).toBe(f.tasks.find((t) => t.slug === 'web-overdue')!.id)
  })
})
