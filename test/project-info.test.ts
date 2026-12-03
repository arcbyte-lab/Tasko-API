import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { variantsSql, type Variants } from '../scripts/variants-sql'
import variants from '../seed/variants.json'
import { api, login } from './helpers'

// v2-A13: Info (GET /projects/:id) and Edit project (PATCH /projects/:id),
// on the seed's brand-refresh: Ana owner, Citra PIC, Budi member, Dimas viewer.

let brand: number
beforeEach(async () => {
  const { statements } = variantsSql(variants as unknown as Variants)
  await env.DB.batch([env.DB.prepare('pragma defer_foreign_keys = on'), ...statements.map((s) => env.DB.prepare(s))])
  brand = (await env.DB.prepare("select id from projects where name = 'brand-refresh'").first<number>('id'))!
})

const as = (who: string) => login(`${who}@arcbyte.dev`)
const edit = async (who: string, body: unknown, id = brand) =>
  api(await as(who), `/projects/${id}`, { method: 'PATCH', body: JSON.stringify(body) })

describe('GET /projects/:id', () => {
  it('answers Info for any member: who runs it, and top-level live tasks by status', async () => {
    const res = await api(await as('dimas'), `/projects/${brand}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      id: brand,
      name: 'brand-refresh',
      status: 'in_progress',
      description: 'New logo, colours and landing page for the 2027 launch.',
      dueDate: expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
      division: { id: 1, name: 'tech' },
      owner: { id: expect.any(Number), name: 'Ana' },
      personInCharge: { id: expect.any(Number), name: 'Citra' },
      memberCount: 4,
      // Six top-level live tasks; the sub-tasks and the archived pair don't count.
      counts: { waiting: 3, in_progress: 1, review: 1, done: 1 },
    })
  })

  it('answers zeros and nulls for an empty project, and 403 to a non-member', async () => {
    const infra = (await env.DB.prepare("select id from projects where name = 'infra'").first<number>('id'))!
    const body = (await (await api(await as('eka'), `/projects/${infra}`)).json()) as Record<string, unknown>
    expect(body).toMatchObject({ dueDate: null, personInCharge: null, counts: { waiting: 0, in_progress: 0, review: 0, done: 0 } })
    expect((await api(await as('mira'), `/projects/${brand}`)).status).toBe(403)
  })
})

describe('PATCH /projects/:id', () => {
  it('the owner and a PIC edit the name, description and due date; it is logged', async () => {
    const res = await edit('ana', { name: '  Brand 2027 ', description: 'New look.', dueDate: '2027-01-15T09:00:00+07:00' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: brand, name: 'Brand 2027', description: 'New look.', dueDate: '2027-01-15' })
    expect((await edit('citra', { description: null })).status).toBe(200)
    const row = await env.DB.prepare('select name, description, due_date from projects where id = ?').bind(brand).first()
    expect(row).toEqual({ name: 'Brand 2027', description: null, due_date: '2027-01-15' })
    const log = await env.DB.prepare("select changes from activity_logs where action = 'project.updated' order by id limit 1").first<string>('changes')
    expect(JSON.parse(log!)).toMatchObject({ name: ['brand-refresh', 'Brand 2027'], dueDate: [expect.any(String), '2027-01-15'] })
  })

  it('logs nothing when nothing changes', async () => {
    expect((await edit('ana', { name: 'brand-refresh' })).status).toBe(200)
    expect(await env.DB.prepare("select count(*) n from activity_logs where action = 'project.updated'").first('n')).toBe(0)
  })

  it('refuses a member, a viewer, a non-member, a bad body and a cancelled project', async () => {
    expect((await edit('budi', { name: 'x' })).status).toBe(403)
    expect((await edit('dimas', { name: 'x' })).status).toBe(403)
    expect((await edit('mira', { name: 'x' })).status).toBe(403)
    for (const body of [{ name: '  ' }, { name: 3 }, { description: 4 }, { dueDate: 'soon' }]) {
      expect((await edit('ana', body)).status, JSON.stringify(body)).toBe(400)
    }
    const cms = (await env.DB.prepare("select id from projects where name = 'legacy-cms'").first<number>('id'))!
    expect((await edit('ana', { name: 'x' }, cms)).status).toBe(409)
  })
})
