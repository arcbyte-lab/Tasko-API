import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A20: a cancelled project's tasks say they are read-only (0029).

const { statements, fixture } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string }[]>
const task = (slug: string) => f.tasks.find((t) => t.slug === slug)!.id
const get = async (path: string) => (await api(await login('mira@arcbyte.dev'), path)).json() as Promise<Record<string, unknown>>

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

describe('readOnly (v2-A20)', () => {
  it('on the detail: a cancelled project’s task, not an open project’s or a division’s', async () => {
    expect((await get(`/tasks/${task('cms-frozen')}/detail`)).readOnly).toBe(true)
    expect((await get(`/tasks/${task('web-today')}/detail`)).readOnly).toBe(false)
    expect((await get(`/tasks/${task('tech-division-task')}/detail`)).readOnly).toBe(false)
  })

  it('on each Discussion row', async () => {
    const { discussions } = (await get('/discussions')) as unknown as { discussions: { name: string; readOnly: boolean }[] }
    const of = (name: string) => discussions.find((d) => d.name === name)!.readOnly
    expect(of('Migrate CMS users')).toBe(true)
    expect(of('Reply to the design review')).toBe(false)
    expect(of('Renew SSL certificate')).toBe(false)
  })
})
