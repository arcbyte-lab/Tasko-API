import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'
import { api, login } from './helpers'

// v2-A22: migrations/0011 moves each repeat (0009, 0012, 0013) onto a schedule
// (0024). The test brings the old columns back on the migrated schema, fills
// them as the old code did, and runs the migration's statements again.

const db = env.DB
const run = (sql: string) => db.prepare(sql).run()
const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith('0011'))!

it('turns a live repeat and an ended one into schedules, linking their tasks', async () => {
  await run('drop index tasks_recurring_task_id_index')
  for (const column of ['repeat', 'repeat_ended', 'series_id']) await run(`alter table tasks add column "${column}"`)
  // Series 23: an earlier occurrence (done) and task 23, the live head, due Mon 09:00 local, 2 left.
  await run(`insert into tasks (id, code, division_id, creator_id, assignee_id, name, status, series_id, due_date, created_at)
             values (900, 'TECH-0900', 1, 2, 1, 'Renew SSL certificate', 'done', 23, '2026-10-26 02:00:00', '2026-10-20 00:00:00')`)
  await run(`update tasks set series_id = 23, due_date = '2026-11-02 02:00:00', created_at = '2026-10-27 00:00:00',
             repeat = '{"every":1,"unit":"week","weekdays":[1,4],"until":null,"count":2}' where id = 23`)
  // An ended daily repeat that was its own series, and a task that never repeated.
  await run(`insert into tasks (id, code, division_id, creator_id, name, status, series_id, due_date, created_at, repeat_ended)
             values (901, 'TECH-0901', 1, 2, 'Backup', 'done', 901, '2026-09-30 10:00:00', '2026-09-29 00:00:00',
                     '{"every":2,"unit":"day","weekdays":[],"until":"2026-09-30","count":null}')`)

  for (const q of migration.queries) await run(q)

  const { results } = await db.prepare('select * from recurring_tasks order by id').all<any>()
  expect(results).toMatchObject([
    {
      id: 23, division_id: 1, creator_id: 2, assignee_id: 1, name: 'Renew SSL certificate', frequency: 'weekly',
      due_time: '09:00', status: 'Active', ends_on: null, ends_after: 3, run_count: 2,
      next_run_at: '2026-11-02 02:00:00', last_run_at: '2026-10-27 00:00:00', created_at: '2026-10-20 00:00:00',
    },
    { id: 901, frequency: 'daily', due_time: '17:00', status: 'Ended', ends_on: '2026-09-30', ends_after: null, run_count: 1, next_run_at: null },
  ])
  expect(JSON.parse(results[0].schedule_days)).toEqual({ every: 1, weekdays: [1, 4] })
  expect(JSON.parse(results[1].schedule_days)).toEqual({ every: 2, weekdays: [] })

  const links = await db.prepare('select id, recurring_task_id r from tasks where id in (1, 23, 900, 901) order by id').all<any>()
  expect(links.results).toEqual([{ id: 1, r: null }, { id: 23, r: 23 }, { id: 900, r: 23 }, { id: 901, r: 901 }])
  const columns = (await db.prepare('pragma table_info(tasks)').all<{ name: string }>()).results.map((c) => c.name)
  expect(columns).not.toContain('repeat')
  expect(columns).not.toContain('series_id')
})

it('leaves nothing of the old repeat routes', async () => {
  const ana = await login('ana@arcbyte.dev')
  expect((await api(ana, '/divisions/1/repeating')).status).toBe(404)
  expect((await api(ana, '/series/23')).status).toBe(404)
  expect((await api(ana, '/series/23', { method: 'DELETE' })).status).toBe(404)
})
