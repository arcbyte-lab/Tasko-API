import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { app } from '../src/index'
import { api, login } from './helpers'

// v2-A4: avatar on /me, changing the password, and the must-change gate.

const change = (token: string, body: unknown) =>
  api(token, '/me/password', { method: 'POST', body: JSON.stringify(body) })
const tokens = async () => (await env.DB.prepare("select count(*) n from personal_access_tokens where tokenable_id = 1").first<{ n: number }>())!.n

describe('avatar', () => {
  it('comes with login and /me, null when unset', async () => {
    await env.DB.prepare("update users set avatar = 'avatars/mira.png' where id = 1").run()
    const res = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'mira@arcbyte.dev', password: 'password' }) }, env)
    const { token, user } = (await res.json()) as { token: string; user: { avatar: string | null } }
    expect(user.avatar).toBe('avatars/mira.png')
    expect(((await (await api(token, '/me')).json()) as { avatar: string | null }).avatar).toBe('avatars/mira.png')
    const ana = await login('ana@arcbyte.dev')
    expect(((await (await api(ana, '/me')).json()) as { avatar: string | null }).avatar).toBeNull()
  })
})

describe('POST /me/password', () => {
  it('refuses a wrong current password and changes nothing', async () => {
    const token = await login()
    expect((await change(token, { current: 'wrong-one', new: 'new-password' })).status).toBe(401)
    expect((await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'mira@arcbyte.dev', password: 'password' }) }, env)).status).toBe(200)
  })

  it('refuses a short, unchanged or missing new password', async () => {
    const token = await login()
    expect((await change(token, { current: 'password', new: 'short' })).status).toBe(400)
    expect((await change(token, { current: 'password', new: 'password' })).status).toBe(400)
    expect((await change(token, { current: 'password' })).status).toBe(400)
  })

  it('sets the new password, keeps this login and signs out the others', async () => {
    const other = await login()
    const token = await login()
    expect(await tokens()).toBe(2)
    expect((await change(token, { current: 'password', new: 'new-password' })).status).toBe(204)

    const as = (password: string) =>
      app.request('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'mira@arcbyte.dev', password }) }, env)
    expect((await as('password')).status).toBe(401)
    expect((await as('new-password')).status).toBe(200)
    expect((await api(token, '/me')).status).toBe(200)
    expect((await api(other, '/me')).status).toBe(401)
  })
})

describe('must change password', () => {
  it('blocks everything but /me, the password change and logout, until it is changed', async () => {
    await env.DB.prepare('update users set must_change_password = 1 where id = 1').run()
    const token = await login()

    const tabs = await api(token, '/tabs')
    expect(tabs.status).toBe(403)
    expect(await tabs.json()).toEqual({ error: 'password_change_required' })
    expect((await api(token, '/me')).status).toBe(200)

    expect((await change(token, { current: 'password', new: 'new-password' })).status).toBe(204)
    expect((await api(token, '/tabs')).status).toBe(200)
    expect(((await (await api(token, '/me')).json()) as { mustChangePassword: boolean }).mustChangePassword).toBe(false)
  })

  it('still lets the user log out', async () => {
    await env.DB.prepare('update users set must_change_password = 1 where id = 1').run()
    const token = await login()
    expect((await api(token, '/auth/logout', { method: 'POST' })).status).toBe(204)
  })
})
