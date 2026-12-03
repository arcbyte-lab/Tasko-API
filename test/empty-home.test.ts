import { env } from 'cloudflare:workers'
import { beforeEach, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-B10: Indra is only in the empty division, so the app's home is empty.

const { statements } = variantsSql(variants as unknown as Variants)

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

it('Indra has private and design, and nothing in either', async () => {
  const token = await login('indra@arcbyte.dev')
  const tabs = (await (await api(token, '/tabs')).json()) as { kind: string; id: number; name: string }[]
  expect(tabs.map((t) => [t.kind, t.name])).toEqual([
    ['private', 'private'],
    ['division', 'design'],
  ])
  for (const t of tabs) {
    const path = t.kind === 'private' ? '/tabs/private/0/tasks' : `/tabs/${t.kind}/${t.id}/tasks`
    expect(await (await api(token, path)).json(), t.name).toEqual([])
  }
})
