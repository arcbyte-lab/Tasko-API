import { Hono } from 'hono'
import { auth, me, requirePasswordChanged, requireUser, type AppEnv } from './auth'
import { tabs } from './tabs'
import { tasks } from './tasks'
import { notifications } from './notifications'
import { projects } from './projects'
import { logs } from './logs'
import { discussions } from './discussions'
import { media, mediaFiles } from './media'
import { recurring, runDue } from './recurring'

const app = new Hono<AppEnv>()

// Public: a health check for uptime probes, and login.
app.get('/', (c) => c.json({ ok: true }))
app.route('/auth', auth)
// A signed link is its own permission (A5), so files are served before login.
app.route('/', mediaFiles)
app.use('*', requireUser)
app.use('*', requirePasswordChanged)

app.get('/me', (c) => c.json(c.get('user')))
app.route('/me', me)

/** Active users whose name or email contains `q`, for the member picker. */
app.get('/users', async (c) => {
  const q = (c.req.query('q') ?? '').trim().replace(/[!%_]/g, '!$&')
  const { results } = await c.env.DB.prepare(
    `select id, name, email from users
     where is_active = 1 and (name like ?1 escape '!' or email like ?1 escape '!')
     order by name, id limit 20`,
  )
    .bind(`%${q}%`)
    .all()
  return c.json(results)
})
app.route('/tabs', tabs)
app.route('/', tasks)
app.route('/notifications', notifications)
app.route('/projects', projects)
app.route('/', logs)
app.route('/', discussions)
app.route('/', media)
app.route('/', recurring)

export { app }

export default {
  fetch: app.fetch,
  // The recurring tasks' cron (0024; wrangler.jsonc's triggers).
  scheduled: (_controller, env, ctx) => ctx.waitUntil(runDue(env.DB).then(() => undefined)),
} satisfies ExportedHandler<CloudflareBindings>
