import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { app } from '../src/index'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A21: the cases F7's Media stands on, as Mira sees them.

const { statements, fixture, objects } = variantsSql(variants as unknown as Variants)
const f = fixture as Record<string, { id: number; slug: string; [k: string]: unknown }[]>
const task = (slug: string) => f.tasks.find((t) => t.slug === slug)!.id

type File = { name: string; type: string; width: number | null; height: number | null; size: number | null; url: string }
const get = async (path: string) => {
  const res = await api(await login('mira@arcbyte.dev'), path)
  expect(res.status).toBe(200)
  return res.json() as Promise<any>
}
const files = async (slug: string, kind = 'all') => (await get(`/media/tasks/${task(slug)}/files?kind=${kind}`)).files as File[]

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
})

describe('media variants (v2-A21)', () => {
  it('folders in several projects, the cancelled one kept, and a division’s own', async () => {
    const { projects, divisions } = await get('/media/folders')
    const names = projects.filter((p: any) => p.files > 0).map((p: any) => p.name)
    expect(names).toEqual(expect.arrayContaining(['tasko-web', 'tasko-app', 'old-site', 'legacy-cms']))
    expect(divisions.find((d: any) => d.name === 'tech').files).toBeGreaterThan(0)
  })

  it('a task with two images and a document, newest first, with dimensions', async () => {
    const all = await files('web-in-progress')
    expect(all.map((x) => [x.name, x.type])).toEqual([
      ['Screenshot 2026-10-06 at 11.51.39.png', 'image'],
      ['navbar-mobile.png', 'image'],
      ['Navbar spec.pdf', 'document'],
    ])
    expect(all[1]).toMatchObject({ width: 720, height: 1280, size: 142000 })
    expect(all[2]).toMatchObject({ width: null, height: null })
    expect(await files('web-in-progress', 'images')).toHaveLength(2)
    expect((await files('web-in-progress', 'documents')).map((x) => x.name)).toEqual(['Navbar spec.pdf'])
  })

  it('a long name, and a link proof under All only', async () => {
    expect((await files('web-today'))[0].name.length).toBeGreaterThan(80)
    expect((await files('web-review')).map((x) => x.type)).toEqual(['link'])
    expect(await files('web-review', 'images')).toEqual([])
  })

  it('every file in R2 has a sample, and a signed link serves it', async () => {
    const keys = objects.map((o) => o.key)
    expect(keys.filter((k) => k.startsWith('attachments/'))).toHaveLength((variants as any).attachments.length)
    expect(keys.some((k) => k.startsWith('proofs/'))).toBe(true)
    for (const o of objects) expect(['sample-landscape.png', 'sample-portrait.png', 'sample.pdf', 'sample.csv']).toContain(o.sample)

    const shot = (await files('web-in-progress'))[0]
    const key = objects.find((o) => o.key.endsWith('Screenshot 2026-10-06 at 11.51.39.png'))!.key
    await env.MEDIA.put(key, new Uint8Array([137, 80, 78, 71]), { httpMetadata: { contentType: 'image/png' } })
    const res = await app.request(new URL(shot.url).pathname + new URL(shot.url).search, {}, env)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
  })

  it('exports the attachments to the fixture with integer references', () => {
    const a = f.attachments.find((x) => x.slug === 'at-division')!
    expect(a.task).toBe(task('tech-division-task'))
    expect(a.user).toBe(f.users.find((u) => u.slug === 'citra')!.id)
  })
})
