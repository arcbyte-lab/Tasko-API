import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { AppEnv } from './auth'
import { assertMember, iso, VISIBLE_DIVISION, VISIBLE_PROJECT } from './tabs'
import { bad, teamTask } from './tasks'

/**
 * Media (arcbyte A5, H13): the files on the viewer's tasks, as the web app's
 * media pages show them. A folder is a project, or a division's tasks outside
 * any project; inside it, one folder per task with files. A task's files are
 * its attachments and its proofs. Archived tasks are left out, as in every tab.
 *
 * The bytes live in R2 (decision 0019). The app gets a link signed here that
 * lasts an hour, so an image widget can load it without the login token.
 */
export const media = new Hono<AppEnv>()

/** Every file of a task, with when it last changed. */
const FILES = `select task_id, coalesce(updated_at, created_at) at from attachments
  union all select task_id, coalesce(updated_at, created_at) from proofs`

type Folder = { id: number; name: string; division?: string; files: number; last: string | null }
const folder = (kind: 'project' | 'division') => (r: Folder) => ({
  kind,
  id: r.id,
  name: r.name,
  ...(r.division === undefined ? {} : { division: r.division }),
  files: r.files,
  lastUpdated: iso(r.last),
})

media.get('/media/folders', async (c) => {
  const me = c.get('user').id
  const db = c.env.DB
  const [projects, divisions] = await Promise.all([
    db
      .prepare(
        `with f as (${FILES})
         select p.id, p.name, (select x.name from divisions x where x.id = p.division_id) division,
           count(f.task_id) files, max(f.at) last
         from projects p
         left join tasks t on t.project_id = p.id and t.cancelled_date is null
         left join f on f.task_id = t.id
         where ${VISIBLE_PROJECT}
         group by p.id order by p.name, p.id`,
      )
      .bind(me)
      .all<Folder>(),
    db
      .prepare(
        `with f as (${FILES})
         select d.id, d.name, count(f.task_id) files, max(f.at) last
         from divisions d
         left join tasks t on t.division_id = d.id and t.project_id is null and t.cancelled_date is null
         left join f on f.task_id = t.id
         where ${VISIBLE_DIVISION}
         group by d.id order by d.name, d.id`,
      )
      .bind(me)
      .all<Folder>(),
  ])
  return c.json({ projects: projects.results.map(folder('project')), divisions: divisions.results.map(folder('division')) })
})

/** One folder's task folders: the tasks in it that have files, newest first. */
media.get('/media/folders/:kind{project|division}/:id{[0-9]+}', async (c) => {
  const kind = c.req.param('kind') as 'project' | 'division'
  const id = Number(c.req.param('id'))
  await assertMember(c.env.DB, kind, id, c.get('user').id)
  const inFolder = kind === 'project' ? 't.project_id = ?1' : 't.project_id is null and t.division_id = ?1'
  const [named, { results }] = await Promise.all([
    c.env.DB.prepare(`select name from ${kind === 'project' ? 'projects' : 'divisions'} where id = ?`).bind(id).first<{ name: string }>(),
    c.env.DB.prepare(
      `with f as (${FILES})
       select t.id, t.code, t.name, count(*) files, max(f.at) last
       from tasks t join f on f.task_id = t.id
       where ${inFolder} and t.cancelled_date is null
       group by t.id order by last desc, t.id desc`,
    )
      .bind(id)
      .all<{ id: number; code: string | null; name: string; files: number; last: string | null }>(),
  ])
  return c.json({
    kind,
    id,
    name: named!.name,
    tasks: results.map((r) => ({ taskId: r.id, code: r.code, name: r.name, files: r.files, lastUpdated: iso(r.last) })),
  })
})

type FileRow = {
  source: 'attachment' | 'proof'
  id: number
  file: string
  original_name: string | null
  size: number | null
  mime: string | null
  width: number | null
  height: number | null
  at: string | null
  uploader_id: number
  uploader_name: string
}

const IMAGE = /\.(png|jpe?g|gif|webp|heic|heif|bmp|svg)$/i
const isLink = (file: string) => /^https?:\/\//i.test(file)
const typeOf = (r: FileRow) =>
  isLink(r.file) ? 'link' : r.mime?.startsWith('image/') || IMAGE.test(r.file) ? 'image' : 'document'

/** The web app's chips: Images and Documents; a link shows only under All. */
const KINDS: Record<string, string | null> = { all: null, images: 'image', documents: 'document' }

/** A task's files, newest first. `kind` is all (default), images or documents. */
media.get('/media/tasks/:id{[0-9]+}/files', async (c) => {
  const only = KINDS[c.req.query('kind') ?? 'all']
  if (only === undefined) throw bad('kind is all, images or documents')
  const task = await teamTask(c)
  const db = c.env.DB
  const [code, { results }] = await Promise.all([
    db.prepare('select code from tasks where id = ?').bind(task.id).first<{ code: string | null }>(),
    db
      .prepare(
        `select 'attachment' source, a.id id, a.file, a.original_name, a.size, a.mime, a.width, a.height,
           coalesce(a.updated_at, a.created_at) at, u.id uploader_id, u.name uploader_name
         from attachments a join users u on u.id = a.user_id where a.task_id = ?1
         union all
         select 'proof', p.id, p.file, p.original_name, p.size, null, null, null,
           coalesce(p.updated_at, p.created_at), u.id, u.name
         from proofs p join users u on u.id = p.user_id where p.task_id = ?1
         order by at desc, id desc`,
      )
      .bind(task.id)
      .all<FileRow>(),
  ])
  const origin = new URL(c.req.url).origin
  const files = await Promise.all(
    results
      .filter((r) => only === null || typeOf(r) === only)
      .map(async (r) => {
        const id = `${r.source}-${r.id}`
        return {
          id,
          source: r.source,
          name: isLink(r.file) ? new URL(r.file).host : (r.original_name ?? r.file.split('/').pop()!),
          type: typeOf(r),
          size: r.size,
          mime: r.mime,
          width: r.width,
          height: r.height,
          url: isLink(r.file) ? r.file : await signedUrl(c.env.MEDIA_URL_KEY, origin, id),
          uploadedAt: iso(r.at),
          uploader: { id: r.uploader_id, name: r.uploader_name },
        }
      }),
  )
  return c.json({ task: { id: task.id, code: code?.code ?? null, name: task.name }, files })
})

/** How long a signed link lasts. */
const LINK_SECONDS = 60 * 60

const b64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function signature(key: string, payload: string) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return crypto.subtle.sign('HMAC', k, new TextEncoder().encode(payload))
}

export async function signedUrl(key: string, origin: string, id: string, now = Date.now()) {
  const exp = Math.floor(now / 1000) + LINK_SECONDS
  return `${origin}/media/files/${id}?exp=${exp}&sig=${b64url(await signature(key, `${id}.${exp}`))}`
}

/**
 * Serves a file from R2 to whoever holds a link signed above. Public: the
 * signature is the permission, checked when the link was made.
 */
export const mediaFiles = new Hono<AppEnv>()

mediaFiles.get('/media/files/:id{(attachment|proof)-[0-9]+}', async (c) => {
  const id = c.req.param('id')
  const exp = Number(c.req.query('exp'))
  const expected = b64url(await signature(c.env.MEDIA_URL_KEY, `${id}.${c.req.query('exp')}`))
  const given = c.req.query('sig') ?? ''
  const enc = new TextEncoder()
  const valid =
    given.length === expected.length && crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(expected))
  if (!valid || !(exp * 1000 > Date.now())) throw new HTTPException(403, { message: 'This link is not valid or has expired' })

  const [source, rowId] = id.split('-')
  const row = await c.env.DB.prepare(
    source === 'proof'
      ? 'select file, original_name, null mime from proofs where id = ?'
      : 'select file, original_name, mime from attachments where id = ?',
  )
    .bind(rowId)
    .first<{ file: string; original_name: string | null; mime: string | null }>()
  const object = row && !isLink(row.file) ? await c.env.MEDIA.get(row.file) : null
  if (!object) throw new HTTPException(404, { message: 'No such file' })

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  if (!headers.has('content-type') && row!.mime) headers.set('content-type', row!.mime)
  headers.set('etag', object.httpEtag)
  headers.set('cache-control', `private, max-age=${Math.max(0, exp - Math.floor(Date.now() / 1000))}`)
  const name = (row!.original_name ?? row!.file.split('/').pop()!).replace(/["\\\r\n]/g, '')
  headers.set('content-disposition', `inline; filename="${name}"`)
  return new Response(object.body, { headers })
})
