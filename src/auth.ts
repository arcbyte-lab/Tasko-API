import { Hono } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { HTTPException } from 'hono/http-exception'
import { createMiddleware } from 'hono/factory'

export type User = { id: number; name: string; email: string; avatar: string | null; mustChangePassword: boolean }

/** How long a login lasts. */
const TOKEN_DAYS = 30
export type AppEnv = { Bindings: CloudflareBindings; Variables: { user: User; tokenId: number } }

const ITERATIONS = 100_000 // the most PBKDF2 iterations Workers allows

const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0))

async function pbkdf2(password: string, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256)
}

/** `pbkdf2_sha256$<iterations>$<salt>$<hash>`, salt and hash in base64. */
export async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  return `pbkdf2_sha256$${ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(password, salt, ITERATIONS))}`
}

/** False, not a throw, for a malformed stored hash, so a bad row is a 401 and not a 500. */
async function verifyPassword(password: string, stored: string) {
  const [scheme, iterations, salt, hash] = stored.split('$')
  if (scheme !== 'pbkdf2_sha256') return false
  try {
    const actual = await pbkdf2(password, unb64(salt), Number(iterations))
    return crypto.subtle.timingSafeEqual(actual, unb64(hash))
  } catch {
    return false
  }
}

// Checked when the email is unknown, so that answer takes as long as a wrong password.
const DUMMY_HASH = `pbkdf2_sha256$${ITERATIONS}$${'A'.repeat(22)}==$${'A'.repeat(43)}=`

const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
const sha256 = async (token: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))

export const auth = new Hono<AppEnv>()

auth.post('/login', async (c) => {
  const body = await c.req.json<{ email?: unknown; password?: unknown } | null>().catch(() => null)
  const { email, password } = body ?? {}
  if (typeof email !== 'string' || typeof password !== 'string') {
    throw new HTTPException(400, { message: 'email and password are required' })
  }
  const row = await c.env.DB.prepare(
    'select id, name, email, avatar, password, is_active, must_change_password from users where email = ? collate nocase',
  )
    .bind(email)
    .first<{ id: number; name: string; email: string; avatar: string | null; password: string; is_active: number; must_change_password: number }>()
  const ok = await verifyPassword(password, row?.password ?? DUMMY_HASH)
  if (!row || !ok || !row.is_active) throw new HTTPException(401, { message: 'Invalid email or password' })

  const token = hex(crypto.getRandomValues(new Uint8Array(32)))
  await c.env.DB.prepare(
    `insert into personal_access_tokens (tokenable_type, tokenable_id, name, token, expires_at, created_at, updated_at)
     values ('user', ?, 'app', ?, datetime('now', '+${TOKEN_DAYS} days'), datetime('now'), datetime('now'))`,
  )
    .bind(row.id, await sha256(token))
    .run()
  // Enforced by requirePasswordChanged until POST /me/password clears it.
  const user: User = { id: row.id, name: row.name, email: row.email, avatar: row.avatar, mustChangePassword: row.must_change_password === 1 }
  return c.json({ token, user })
})

/** Every route but login: a live token for an active user. */
export const requireUser = bearerAuth<AppEnv>({
  verifyToken: async (token, c) => {
    const row = await c.env.DB.prepare(
      `select t.id token_id, u.id, u.name, u.email, u.avatar, u.must_change_password from personal_access_tokens t
       join users u on u.id = t.tokenable_id and t.tokenable_type = 'user'
       where t.token = ? and u.is_active = 1 and (t.expires_at is null or t.expires_at > datetime('now'))`,
    )
      .bind(await sha256(token))
      .first<{ token_id: number; id: number; name: string; email: string; avatar: string | null; must_change_password: number }>()
    if (!row) return false
    // At most one write an hour per token, not one per request.
    await c.env.DB.prepare(
      "update personal_access_tokens set last_used_at = datetime('now') where id = ? and (last_used_at is null or last_used_at < datetime('now', '-1 hour'))",
    )
      .bind(row.token_id)
      .run()
    c.set('user', { id: row.id, name: row.name, email: row.email, avatar: row.avatar, mustChangePassword: row.must_change_password === 1 })
    c.set('tokenId', row.token_id)
    return true
  },
})

auth.post('/logout', requireUser, async (c) => {
  await c.env.DB.prepare('delete from personal_access_tokens where id = ?').bind(c.get('tokenId')).run()
  return c.body(null, 204)
})

/** Shortest new password (v2-A4). */
const MIN_PASSWORD = 8

/**
 * The viewer's own account. Changing the password keeps this login and signs
 * out every other one, and clears must_change_password.
 */
export const me = new Hono<AppEnv>()

me.post('/password', async (c) => {
  const body = await c.req.json<{ current?: unknown; new?: unknown } | null>().catch(() => null)
  const { current, new: next } = body ?? {}
  if (typeof current !== 'string' || typeof next !== 'string') {
    throw new HTTPException(400, { message: 'current and new are required' })
  }
  if (next.length < MIN_PASSWORD) throw new HTTPException(400, { message: `the new password needs at least ${MIN_PASSWORD} characters` })
  if (next === current) throw new HTTPException(400, { message: 'the new password must differ from the current one' })

  const user = c.get('user')
  const row = await c.env.DB.prepare('select password from users where id = ?').bind(user.id).first<{ password: string }>()
  if (!row || !(await verifyPassword(current, row.password))) throw new HTTPException(401, { message: 'The current password is wrong' })

  await c.env.DB.batch([
    c.env.DB.prepare("update users set password = ?, must_change_password = 0, updated_at = datetime('now') where id = ?").bind(
      await hashPassword(next),
      user.id,
    ),
    c.env.DB.prepare("delete from personal_access_tokens where tokenable_type = 'user' and tokenable_id = ? and id != ?").bind(
      user.id,
      c.get('tokenId'),
    ),
  ])
  return c.body(null, 204)
})

/** Loose on purpose: an @ with something either side and a dot after it. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Name, email, or both (v2-A9, 0031). A changed email ends every login of
 * the user, this one too (0039); a name alone doesn't. Role and division
 * are set by an admin, so anything else in the body is ignored.
 */
me.patch('/', async (c) => {
  const body = await c.req.json<{ name?: unknown; email?: unknown } | null>().catch(() => null)
  const user = c.get('user')
  const name = body?.name === undefined ? user.name : typeof body.name === 'string' ? body.name.trim() : ''
  const email = body?.email === undefined ? user.email : typeof body.email === 'string' ? body.email.trim() : ''
  if (!name) throw new HTTPException(400, { message: 'the name must not be empty' })
  if (!EMAIL.test(email)) throw new HTTPException(400, { message: 'the email is not a valid address' })
  const taken = await c.env.DB.prepare('select 1 from users where email = ? collate nocase and id != ?').bind(email, user.id).first()
  if (taken) throw new HTTPException(409, { message: 'That email is already in use' })

  // The same address in another case is not a change.
  const emailChanged = email.toLowerCase() !== user.email.toLowerCase()
  await c.env.DB.batch([
    c.env.DB.prepare("update users set name = ?, email = ?, updated_at = datetime('now') where id = ?").bind(name, email, user.id),
    ...(emailChanged
      ? [c.env.DB.prepare("delete from personal_access_tokens where tokenable_type = 'user' and tokenable_id = ?").bind(user.id)]
      : []),
  ])
  return c.json({ ...user, name, email } satisfies User)
})

/**
 * While must_change_password is set, only /me, the password change and
 * logout answer; everything else is 403 with a code the app can act on.
 */
export const requirePasswordChanged = createMiddleware<AppEnv>(async (c, next) => {
  const open = (c.req.method === 'GET' && c.req.path === '/me') || (c.req.method === 'POST' && c.req.path === '/me/password')
  if (c.get('user').mustChangePassword && !open) return c.json({ error: 'password_change_required' }, 403)
  await next()
})
