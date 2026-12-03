import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { api, login } from './helpers'

// v2-A9: PATCH /me changes the name and the email (0031); an email change signs out (0039).

const patch = (token: string, body: unknown) => api(token, '/me', { method: 'PATCH', body: JSON.stringify(body) })
const tokens = async () =>
  (await env.DB.prepare("select count(*) n from personal_access_tokens where tokenable_id = 1").first<{ n: number }>())!.n

describe('PATCH /me', () => {
  it('changes the name alone, trimmed, and keeps every login', async () => {
    const other = await login()
    const token = await login()
    const res = await patch(token, { name: '  Mira Lestari ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 1, name: 'Mira Lestari', email: 'mira@arcbyte.dev' })
    expect(await tokens()).toBe(2)
    expect(await (await api(other, '/me')).json()).toMatchObject({ name: 'Mira Lestari' })
  })

  it('changes the email and ends every login, this one too', async () => {
    const other = await login()
    const token = await login()
    const res = await patch(token, { email: 'mira.l@arcbyte.dev' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ name: 'Mira', email: 'mira.l@arcbyte.dev' })
    expect(await tokens()).toBe(0)
    expect((await api(token, '/me')).status).toBe(401)
    expect((await api(other, '/me')).status).toBe(401)
    expect(await login('mira.l@arcbyte.dev')).toBeTruthy()
  })

  it('changes both at once', async () => {
    const res = await patch(await login(), { name: 'M', email: 'm@arcbyte.dev' })
    expect(await res.json()).toMatchObject({ name: 'M', email: 'm@arcbyte.dev' })
  })

  it('refuses an empty name or a bad email, and changes nothing', async () => {
    const token = await login()
    expect((await patch(token, { name: '   ' })).status).toBe(400)
    expect((await patch(token, { name: 42 })).status).toBe(400)
    expect((await patch(token, { email: 'not-an-email' })).status).toBe(400)
    expect(await (await api(token, '/me')).json()).toMatchObject({ name: 'Mira', email: 'mira@arcbyte.dev' })
  })

  it("refuses someone else's email in any case with 409", async () => {
    const token = await login()
    expect((await patch(token, { email: 'ANA@arcbyte.dev' })).status).toBe(409)
    expect((await api(token, '/me')).status).toBe(200)
  })

  it('takes the same email in another case as no change: no sign-out', async () => {
    const token = await login()
    expect((await patch(token, { email: 'Mira@Arcbyte.dev' })).status).toBe(200)
    expect((await api(token, '/me')).status).toBe(200)
  })

  it('ignores any other field', async () => {
    const token = await login()
    const res = await patch(token, { name: 'Mira', mustChangePassword: true, id: 9 })
    expect(await res.json()).toMatchObject({ id: 1, mustChangePassword: false })
  })
})
