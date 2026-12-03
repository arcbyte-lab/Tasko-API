import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A7: /tabs leaves cancelled projects out (0029); everything else still
// reaches them. On the seed variants: Mira is a member of legacy-cms.

const { statements, fixture } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string }[]>
const idOf = (kind: string, slug: string) => f[kind].find((r) => r.slug === slug)!.id
const cms = idOf('projects', 'legacy-cms')

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

const asMira = async (path: string) => api(await login('mira@arcbyte.dev'), path)

describe('a cancelled project', () => {
  it('is not in /tabs; planning and completed ones are', async () => {
    const tabs = (await (await asMira('/tabs')).json()) as { kind: string; name: string }[]
    const projects = tabs.filter((t) => t.kind === 'project').map((t) => t.name)
    expect(projects).not.toContain('legacy-cms')
    expect(projects).toEqual(expect.arrayContaining(['tasko-web', 'tasko-app', 'old-site']))
  })

  it('still answers its tab’s tasks and a task’s detail for a member', async () => {
    expect((await asMira(`/tabs/project/${cms}/tasks`)).status).toBe(200)
    expect((await asMira(`/tasks/${idOf('tasks', 'cms-frozen')}/detail`)).status).toBe(200)
  })

  it('stays in Media', async () => {
    const body = (await (await asMira('/media/folders')).json()) as { projects: { name: string }[] }
    expect(body.projects.map((p) => p.name)).toContain('legacy-cms')
  })
})
