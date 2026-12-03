import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'

// v2-A3: the schema for v2's gaps (migrations/0009_v2_gaps.sql).

const db = env.DB
const one = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>()
const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run()

/** The migration's own backfill, run again on the seeded data. */
const backfill = () => {
  const m = env.TEST_MIGRATIONS.find((m) => m.name.startsWith('0009'))!
  return run(m.queries.find((q) => q.includes('SET reviewer_id'))!)
}

describe('proof rule (0030)', () => {
  it('takes image, file, link or none', async () => {
    for (const rule of ['image', 'file', 'link', null]) {
      await run('update tasks set required_proof_type = ? where id = 6', rule)
      expect((await one<{ r: string | null }>('select required_proof_type r from tasks where id = 6'))!.r).toBe(rule)
    }
  })

  it('refuses anything else, on update and on insert', async () => {
    await expect(run("update tasks set required_proof_type = 'photo' where id = 6")).rejects.toThrow(/image, file or link/)
    await expect(
      run(`insert into tasks (code, division_id, creator_id, name, status, required_proof_type)
           values ('TECH-9999', 1, 2, 'x', 'waiting', 'pdf')`),
    ).rejects.toThrow(/image, file or link/)
  })
})

describe('reviewer (0036)', () => {
  it('backfills a project task with its person-in-charge', async () => {
    await run('update tasks set reviewer_id = null')
    await backfill()
    // TW-0041 needs an image; Ana is tasko-web's person-in-charge.
    expect((await one<{ r: number }>('select reviewer_id r from tasks where id = 5'))!.r).toBe(2)
    // A task without a proof rule gets none.
    expect((await one<{ r: number | null }>('select reviewer_id r from tasks where id = 6'))!.r).toBeNull()
  })

  it('backfills a division task with the first lead by join date', async () => {
    // Citra becomes a supervisor who joined long before Ana, the admin.
    await run(`update division_members set role_type = 'supervisor', created_at = datetime('now', '-2 years')
               where user_id = 4 and division_id = 1`)
    await run("update tasks set required_proof_type = 'link', reviewer_id = null where id = 23")
    await backfill()
    expect((await one<{ r: number }>('select reviewer_id r from tasks where id = 23'))!.r).toBe(4)
  })

  it('is cleared when the reviewer’s user is deleted', async () => {
    await run(`insert into users (id, name, email, password) values (99, 'Temp', 'temp@arcbyte.dev', 'x')`)
    await run('update tasks set reviewer_id = 99 where id = 7')
    await run('delete from users where id = 99')
    expect((await one<{ r: number | null }>('select reviewer_id r from tasks where id = 7'))!.r).toBeNull()
  })
})

describe('proofs (0030)', () => {
  it('are links unless said otherwise, and refuse other kinds', async () => {
    expect((await one<{ k: string }>('select kind k from proofs limit 1'))!.k).toBe('link')
    await expect(run("update proofs set kind = 'video'")).rejects.toThrow(/CHECK/)
    await run("update proofs set kind = 'image', file_key = 'proofs/7/shot.png' where task_id = 7")
    expect((await one<{ k: string }>('select file_key k from proofs where task_id = 7'))!.k).toBe('proofs/7/shot.png')
  })
})

describe('recurring schedules (0024)', () => {
  const insert = (status: string) =>
    run(
      `insert into recurring_tasks (division_id, creator_id, name, frequency, status)
       values (1, 2, 'Standup notes', 'weekly', ?)`,
      status,
    )

  it('are Active, Paused or Ended, and nothing else', async () => {
    for (const s of ['Active', 'Paused', 'Ended']) await insert(s)
    expect((await one<{ n: number }>('select count(*) n from recurring_tasks'))!.n).toBe(3)
    await expect(insert('Stopped')).rejects.toThrow(/CHECK/)
  })

  it('may lose their assignee but keep running', async () => {
    await run(`insert into users (id, name, email, password) values (98, 'Gone', 'gone@arcbyte.dev', 'x')`)
    await run(
      `insert into recurring_tasks (division_id, creator_id, assignee_id, name, frequency)
       values (1, 2, 98, 'Backup check', 'daily')`,
    )
    await run('delete from users where id = 98')
    const row = await one<{ a: number | null; s: string }>('select assignee_id a, status s from recurring_tasks')
    expect(row).toEqual({ a: null, s: 'Active' })
  })
})
