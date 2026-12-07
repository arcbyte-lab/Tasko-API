import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { app } from '../src/index'
import { signedUrl } from '../src/media'
import { api, login } from './helpers'

let mira: string
beforeEach(async () => {
  mira = await login()
})

const get = async (path: string, token = mira) => {
  const res = await api(token, path)
  const text = await res.text()
  return { status: res.status, body: (res.ok ? JSON.parse(text) : text) as any }
}

/** Someone with no division or project, logging in with Mira's password. */
async function outsider() {
  await env.DB.prepare(
    "insert into users (id, name, email, password, must_change_password, created_at, updated_at) select 50, 'Zed', 'zed@arcbyte.dev', password, 0, created_at, updated_at from users where id = 1",
  ).run()
  return login('zed@arcbyte.dev')
}

/** Follows a signed link the way the app's image widget does: no login. */
const open = (url: string) => app.request(new URL(url).pathname + new URL(url).search, {}, env)

describe('media folders', () => {
  it('lists the viewer’s projects and divisions with their file counts', async () => {
    const { body } = await get('/media/folders')
    expect(body.projects.map((p: any) => p.name)).toEqual(['tasko-app', 'tasko-web'])
    const web = body.projects.find((p: any) => p.name === 'tasko-web')
    // three attachments on TW-0041, a proof each on TW-0043 and TW-0048
    expect(web).toMatchObject({ kind: 'project', id: 2, division: 'tech', files: 5 })
    expect(web.lastUpdated).toMatch(/Z$/)
    expect(body.projects[0]).toMatchObject({ name: 'tasko-app', files: 0, lastUpdated: null })
    expect(body.divisions).toEqual([expect.objectContaining({ kind: 'division', id: 1, name: 'tech', files: 1 })])
  })

  it('a project’s task folders, newest file first', async () => {
    const { body } = await get('/media/folders/project/2')
    expect(body).toMatchObject({ kind: 'project', id: 2, name: 'tasko-web' })
    expect(body.tasks.map((t: any) => [t.code, t.files])).toEqual([
      ['TW-0041', 3],
      ['TW-0043', 1],
      ['TW-0048', 1],
    ])
  })

  it('a division folder holds only its tasks outside any project', async () => {
    const { body } = await get('/media/folders/division/1')
    expect(body.tasks).toEqual([expect.objectContaining({ taskId: 23, code: 'TECH-0001', files: 1 })])
  })

  it('an archived task drops out of the counts and the folder', async () => {
    await env.DB.prepare("update tasks set cancelled_date = datetime('now') where id = 5").run()
    const { body } = await get('/media/folders')
    expect(body.projects.find((p: any) => p.id === 2).files).toBe(2)
    const folder = await get('/media/folders/project/2')
    expect(folder.body.tasks.map((t: any) => t.taskId)).not.toContain(5)
  })

  it('follows membership', async () => {
    const zed = await outsider()
    expect((await get('/media/folders', zed)).body).toEqual({ projects: [], divisions: [] })
    expect((await get('/media/folders/project/2', zed)).status).toBe(403)
    expect((await get('/media/folders/division/1', zed)).status).toBe(403)
    expect((await get('/media/tasks/5/files', zed)).status).toBe(403)
  })
})

describe('a task’s files', () => {
  it('all of them, newest first, with what the info sheet needs', async () => {
    const { body } = await get('/media/tasks/5/files')
    expect(body.task).toEqual({ id: 5, code: 'TW-0041', name: 'Fix login redirect' })
    expect(body.files.map((f: any) => [f.name, f.type])).toEqual([
      ['redirect-notes.pdf', 'document'],
      ['login-after.png', 'image'],
      ['login-before.png', 'image'],
    ])
    expect(body.files[2]).toMatchObject({
      id: expect.stringMatching(/^attachment-\d+$/),
      source: 'attachment',
      size: 248311,
      mime: 'image/png',
      width: 1280,
      height: 720,
      uploader: { id: 3, name: 'Budi' },
    })
    expect(body.files[2].uploadedAt).toMatch(/Z$/)
    expect(body.files[2].url).toMatch(/\/media\/files\/attachment-\d+\?exp=\d+&sig=/)
  })

  it('the Images and Documents chips; a link shows only under All', async () => {
    const images = await get('/media/tasks/5/files?kind=images')
    expect(images.body.files.map((f: any) => f.name)).toEqual(['login-after.png', 'login-before.png'])
    const documents = await get('/media/tasks/5/files?kind=documents')
    expect(documents.body.files.map((f: any) => f.name)).toEqual(['redirect-notes.pdf'])

    const proof = await get('/media/tasks/7/files')
    expect(proof.body.files).toEqual([
      expect.objectContaining({
        source: 'proof',
        type: 'link',
        name: 'github.com',
        url: 'https://github.com/arcbyte-lab/tasko-api/pull/42',
        uploader: { id: 3, name: 'Budi' },
      }),
    ])
    expect((await get('/media/tasks/7/files?kind=documents')).body.files).toEqual([])
  })

  it('refuses an unknown kind', async () => {
    expect((await get('/media/tasks/5/files?kind=videos')).status).toBe(400)
  })
})

describe('signed links', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

  async function firstImage() {
    await env.MEDIA.put('tasks/5/login-before.png', PNG, { httpMetadata: { contentType: 'image/png' } })
    const { body } = await get('/media/tasks/5/files?kind=images')
    return body.files.find((f: any) => f.name === 'login-before.png')
  }

  it('serves the file without a login', async () => {
    const res = await open((await firstImage()).url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-disposition')).toBe('inline; filename="login-before.png"')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG)
  })

  it('refuses a changed signature, another file, or an expired link', async () => {
    const file = await firstImage()
    expect((await open(file.url.replace(/sig=./, 'sig=x'))).status).toBe(403)
    const other = file.url.replace(/attachment-\d+/, 'attachment-999')
    expect((await open(other)).status).toBe(403)
    const old = await signedUrl(env.MEDIA_URL_KEY, 'http://x', file.id, Date.now() - 2 * 60 * 60 * 1000)
    expect((await open(old)).status).toBe(403)
  })

  it('a row whose object is missing is a 404', async () => {
    const { body } = await get('/media/tasks/5/files?kind=documents')
    expect((await open(body.files[0].url)).status).toBe(404)
  })
})
