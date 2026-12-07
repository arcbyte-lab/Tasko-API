/**
 * v2-A5: turns seed/variants.json into the SQL that fills a database, and into
 * the fixture the app's fake reads (Tasko-Flutter fixtures/variants.json).
 * Both use the same integer ids, so the app and staging agree on every id.
 *
 *   bun scripts/variants-sql.ts                       # writes seed/variants.sql
 *   bun scripts/variants-sql.ts ../Tasko-Flutter      # also writes the app's fixture
 *   bun run seed:variants                             # the above, then fills the local DB
 *
 * Slug ids become integers in file order. "Days from today" become dates in the
 * team's day (UTC+7), as seed.sql does. Every user's password is "password".
 * A task's `parent` makes it a sub-task (list the parent first); its
 * `archivedDaysAgo` archives it, as `cancelled_date` does (0019).
 * A task in review gets one proof by its assignee, unless `proofs` lists its
 * submissions (F5); `reviews`, `extensionRequests` and `comments` are as sent.
 * `reads` marks how far a user has read a thread (F6). `attachments` are a
 * task's files (F7); each names a `sample` in seed/media, and every file in
 * R2 (attachments, image and file proofs) gets one in the local bucket:
 *
 *   bun scripts/variants-sql.ts --r2                  # puts them into the local R2
 *
 * `recurring` are schedules (F8, 0024); a task's `recurring` makes it one of
 * their occurrences, due at the schedule's `dueTime`. A schedule's run count is
 * its occurrences; an Active one's next run is its latest occurrence's due
 * date (the next is created then), or `nextRunInDays` before its first.
 * Filling staging (--remote) wipes it: only when the owner says go.
 */

type Row = { id: string; why: string; [k: string]: unknown }
export type Variants = { about: string } & Record<string, Row[]>

/** Mira's hash in seed.sql: the password "password". Test data only. */
const PASSWORD = 'pbkdf2_sha256$100000$aYcZ4HbhItQTTOEf14sASQ==$6YMHsCe+OdE3SEMDxafk9UPvpgBl6B4hkcKWIFgoEXA='

/** Which field points at which list. */
const REFS: Record<string, Record<string, string>> = {
  divisionMembers: { user: 'users', division: 'divisions' },
  projects: { division: 'divisions', creator: 'users' },
  projectMembers: { user: 'users', project: 'projects' },
  tasks: { division: 'divisions', project: 'projects', creator: 'users', assignee: 'users', parent: 'tasks', recurring: 'recurring' },
  recurring: { division: 'divisions', creator: 'users', assignee: 'users' },
  personalTasks: { owner: 'users' },
  notifications: { user: 'users', actor: 'users', task: 'tasks', project: 'projects' },
  proofs: { task: 'tasks', user: 'users' },
  reviews: { task: 'tasks', reviewer: 'users' },
  extensionRequests: { task: 'tasks', requester: 'users' },
  comments: { task: 'tasks', user: 'users' },
  reads: { user: 'users', task: 'tasks' },
  attachments: { task: 'tasks', user: 'users' },
}

const q = (v: unknown) => (v === undefined || v === null ? 'null' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`)
/** Midnight of the team's day, N days from today, stored as UTC. */
const day = (n: unknown) => (n === undefined ? 'null' : `datetime('now', '+7 hours', 'start of day', '-7 hours', '${Number(n) >= 0 ? '+' : ''}${n} days')`)
const date = (n: unknown) => (n === undefined ? 'null' : `date('now', '+7 hours', '${Number(n) >= 0 ? '+' : ''}${n} days')`)
const ago = (n: unknown) => (n === undefined ? "datetime('now')" : `datetime('now', '-${n} days')`)
const NOW = "datetime('now')"
const hoursAgo = (n: unknown) => `datetime('now', '-${Number(n ?? 0)} hours')`
/** [day] at a team wall-clock time, `HH:MM`. */
const dayAt = (n: unknown, time: unknown) => {
  if (n === undefined || time === undefined) return day(n)
  const [h, m] = String(time).split(':')
  return `datetime(${day(n)}, '+${Number(h)} hours', '+${Number(m)} minutes')`
}

/** The statements that empty the tables and fill them, and the fixture for the app. */
export function variantsSql(v: Variants) {
  const idOf: Record<string, Map<string, number>> = {}
  for (const [kind, rows] of Object.entries(v)) {
    if (Array.isArray(rows)) idOf[kind] = new Map(rows.map((r, i) => [r.id, i + 1]))
  }
  const ref = (kind: string, field: string, slug: unknown) => {
    if (slug === undefined) return undefined
    const id = idOf[REFS[kind][field]].get(slug as string)
    if (id === undefined) throw new Error(`${kind}: ${field} "${slug}" is not in variants.json`)
    return id
  }

  // Codes: the division's prefix and a counter per division.
  const counters = new Map<string, number>()
  const codeOf = new Map<string, string>()
  for (const t of v.tasks) {
    const prefix = v.divisions.find((d) => d.id === t.division)!.prefix as string
    const n = (counters.get(prefix) ?? 0) + 1
    counters.set(prefix, n)
    codeOf.set(t.id, `${prefix}-${String(n).padStart(4, '0')}`)
  }

  // Every R2 object the rows point at, and the sample file to put there (F7).
  const objects: { key: string; sample: string }[] = []

  const statements = [
    // Children before parents, as seed.sql does.
    ...['notifications', 'discussion_reads', 'activity_logs', 'task_deadline_requests', 'attachments', 'proofs', 'comments', 'task_reviews', 'tasks', 'recurring_tasks', 'personal_tasks', 'personal_access_tokens', 'project_members', 'projects', 'division_members', 'divisions', 'users', 'sqlite_sequence'].map(
      (t) => `delete from ${t};`,
    ),
    ...v.users.map(
      (u, i) =>
        `insert into users (id, name, email, password, must_change_password, created_at, updated_at) values (${i + 1}, ${q(u.name)}, ${q(u.email)}, ${q(PASSWORD)}, ${u.mustChangePassword ? 1 : 0}, ${NOW}, ${NOW});`,
    ),
    ...v.divisions.map(
      (d, i) => `insert into divisions (id, prefix, name, slug, created_at, updated_at) values (${i + 1}, ${q(d.prefix)}, ${q(d.name)}, ${q(d.name)}, ${NOW}, ${NOW});`,
    ),
    ...v.divisionMembers.map(
      (m, i) =>
        `insert into division_members (id, user_id, division_id, role_type, created_at, updated_at) values (${i + 1}, ${ref('divisionMembers', 'user', m.user)}, ${ref('divisionMembers', 'division', m.division)}, ${q(m.role)}, ${ago(m.joinedDaysAgo)}, ${NOW});`,
    ),
    ...v.projects.map(
      (p, i) =>
        `insert into projects (id, name, description, division_id, creator_id, status, due_date, created_at, updated_at) values (${i + 1}, ${q(p.name)}, ${q(p.description)}, ${ref('projects', 'division', p.division)}, ${ref('projects', 'creator', p.creator)}, ${q(p.status)}, ${date(p.dueInDays)}, ${NOW}, ${NOW});`,
    ),
    ...v.projectMembers.map(
      (m, i) =>
        `insert into project_members (id, project_id, user_id, role, created_at, updated_at) values (${i + 1}, ${ref('projectMembers', 'project', m.project)}, ${ref('projectMembers', 'user', m.user)}, ${q(m.role)}, ${NOW}, ${NOW});`,
    ),
    ...(v.recurring ?? []).map((s, i) => {
      const occ = v.tasks.filter((t) => t.recurring === s.id).sort((a, b) => Number(a.dueInDays) - Number(b.dueInDays))
      const latest = occ.at(-1)
      const next = s.status !== 'Active' ? 'null' : latest ? dayAt(latest.dueInDays, s.dueTime) : dayAt(s.nextRunInDays, s.dueTime)
      const last = occ.length >= 2 ? dayAt(occ.at(-2)!.dueInDays, s.dueTime) : occ.length ? ago(s.createdDaysAgo) : 'null'
      const days = JSON.stringify({ every: s.every ?? 1, weekdays: s.weekdays ?? [] })
      return `insert into recurring_tasks (id, division_id, creator_id, assignee_id, name, description, priority_level, required_proof_type, frequency, schedule_days, due_time, status, paused_at, ends_on, ends_after, run_count, last_run_at, next_run_at, created_at, updated_at) values (${i + 1}, ${ref('recurring', 'division', s.division)}, ${ref('recurring', 'creator', s.creator)}, ${q(ref('recurring', 'assignee', s.assignee))}, ${q(s.name)}, ${q(s.note)}, ${q(s.priority ?? 2)}, ${q(s.proofRule)}, ${q(s.frequency)}, ${q(days)}, ${q(s.dueTime)}, ${q(s.status)}, ${s.pausedDaysAgo === undefined ? 'null' : ago(s.pausedDaysAgo)}, ${date(s.endsOnInDays)}, ${q(s.endsAfter)}, ${occ.length}, ${last}, ${next}, ${ago(s.createdDaysAgo)}, ${NOW});`
    }),
    ...v.tasks.map(
      (t, i) =>
        `insert into tasks (id, code, parent_id, division_id, project_id, creator_id, assignee_id, name, description, priority_level, status, due_date, completed_date, review_date, required_proof_type, cancelled_date, recurring_task_id, created_at, updated_at) values (${i + 1}, ${q(codeOf.get(t.id))}, ${q(ref('tasks', 'parent', t.parent))}, ${q(ref('tasks', 'division', t.division))}, ${q(ref('tasks', 'project', t.project))}, ${q(ref('tasks', 'creator', t.creator))}, ${q(ref('tasks', 'assignee', t.assignee))}, ${q(t.name)}, ${q(t.description)}, ${q(t.priority ?? 2)}, ${q(t.status)}, ${dayAt(t.dueInDays, v.recurring?.find((s) => s.id === t.recurring)?.dueTime)}, ${t.completedDaysAgo === undefined ? 'null' : day(-Number(t.completedDaysAgo))}, ${t.status === 'review' ? NOW : 'null'}, ${q(t.proofRule)}, ${t.archivedDaysAgo === undefined ? 'null' : ago(t.archivedDaysAgo)}, ${q(ref('tasks', 'recurring', t.recurring))}, ${NOW}, ${NOW});`,
    ),
    // A task in review was sent with its proof (0004): one by its assignee,
    // unless `proofs` lists its submissions.
    ...v.tasks.flatMap((t, i) => {
      const listed = (v.proofs ?? []).filter((p) => p.task === t.id)
      if (!listed.length && (t.status !== 'review' || !t.proofRule)) return []
      const sent = listed.length ? listed : [{ user: t.assignee, hoursAgo: 1 }]
      return sent.map((p, n) => {
        const key = t.proofRule === 'link' ? null : `proofs/${i + 1}/proof-${n + 1}.${t.proofRule === 'image' ? 'png' : 'pdf'}`
        if (key) objects.push({ key, sample: t.proofRule === 'image' ? 'sample-landscape.png' : 'sample.pdf' })
        const file = key ?? `https://example.com/proof/${i + 1}/${n + 1}`
        return `insert into proofs (task_id, user_id, file, kind, file_key, created_at, updated_at) values (${i + 1}, ${q(ref('tasks', 'assignee', p.user))}, ${q(file)}, ${q(t.proofRule ?? 'link')}, ${q(key)}, ${hoursAgo(p.hoursAgo)}, ${hoursAgo(p.hoursAgo)});`
      })
    }),
    ...(v.reviews ?? []).map(
      (r) =>
        `insert into task_reviews (task_id, reviewer_id, decision, reason, created_at, updated_at) values (${ref('reviews', 'task', r.task)}, ${ref('reviews', 'reviewer', r.reviewer)}, ${q(r.decision)}, ${q(r.reason)}, ${hoursAgo(r.hoursAgo)}, ${hoursAgo(r.hoursAgo)});`,
    ),
    ...(v.extensionRequests ?? []).map((x) => {
      const t = v.tasks.find((t) => t.id === x.task)!
      return `insert into task_deadline_requests (task_id, requester_id, current_due_date, requested_due_date, reason, status, created_at, updated_at) values (${ref('extensionRequests', 'task', x.task)}, ${ref('extensionRequests', 'requester', x.requester)}, ${day(t.dueInDays)}, ${day(x.dueInDays)}, ${q(x.reason)}, 'pending', ${hoursAgo(x.hoursAgo)}, ${hoursAgo(x.hoursAgo)});`
    }),
    // Oldest first, so ids follow time as they do live: /discussions orders by id.
    ...[...(v.comments ?? [])].sort((a, b) => Number(b.hoursAgo ?? 0) - Number(a.hoursAgo ?? 0)).map(
      (m) =>
        `insert into comments (task_id, user_id, comment, created_at, updated_at) values (${ref('comments', 'task', m.task)}, ${ref('comments', 'user', m.user)}, ${q(m.body)}, ${hoursAgo(m.hoursAgo)}, ${hoursAgo(m.hoursAgo)});`,
    ),
    ...(v.attachments ?? []).map((a, i) => {
      const key = `attachments/${ref('attachments', 'task', a.task)}/${i + 1}-${a.name}`
      objects.push({ key, sample: a.sample as string })
      return `insert into attachments (id, task_id, user_id, file, original_name, size, mime, width, height, created_at, updated_at) values (${i + 1}, ${ref('attachments', 'task', a.task)}, ${ref('attachments', 'user', a.user)}, ${q(key)}, ${q(a.name)}, ${q(a.size)}, ${q(a.mime)}, ${q(a.width)}, ${q(a.height)}, ${hoursAgo(a.hoursAgo)}, ${hoursAgo(a.hoursAgo)});`
    }),
    ...(v.reads ?? []).map(
      (x) =>
        `insert into discussion_reads (user_id, task_id, last_read_at) values (${ref('reads', 'user', x.user)}, ${ref('reads', 'task', x.task)}, ${hoursAgo(x.hoursAgo)});`,
    ),
    // Mira's bell (0038): `data` as notify() writes it, so GET /notifications
    // words it and finds its target. Their ids are the slugs, in SQL and export.
    ...(v.notifications ?? []).map((n) => {
      const task = n.task === undefined ? undefined : v.tasks.find((t) => t.id === n.task)!
      const project = n.project === undefined ? undefined : v.projects.find((p) => p.id === n.project)!
      const data = {
        actorId: ref('notifications', 'actor', n.actor),
        ...(task && { taskId: ref('notifications', 'task', n.task), taskName: task.name }),
        ...(n.approved !== undefined && { approved: n.approved }),
        ...(project && { projectId: ref('notifications', 'project', n.project), projectName: project.name }),
      }
      const at = `datetime('now', '-${n.hoursAgo ?? 0} hours')`
      return `insert into notifications (id, type, notifiable_type, notifiable_id, data, read_at, created_at, updated_at) values (${q(n.id)}, ${q(n.type)}, 'user', ${ref('notifications', 'user', n.user)}, ${q(JSON.stringify(data))}, ${n.read ? at : 'null'}, ${at}, ${at});`
    }),
    ...v.personalTasks.map(
      (t, i) =>
        `insert into personal_tasks (id, user_id, title, note, status, priority_level, due_date, completed_at, created_at, updated_at) values (${i + 1}, ${ref('personalTasks', 'owner', t.owner)}, ${q(t.title)}, ${q(t.note)}, ${q(t.status)}, ${q(t.priority ?? 2)}, ${day(t.dueInDays)}, ${t.completedDaysAgo === undefined ? 'null' : day(-Number(t.completedDaysAgo))}, ${NOW}, ${NOW});`,
    ),
  ]

  // The same cases with integer ids; `slug` keeps the readable name for tests.
  const fixture: Record<string, unknown> = { about: v.about }
  for (const [kind, rows] of Object.entries(v)) {
    if (!Array.isArray(rows)) continue
    fixture[kind] = rows.map((r, i) => {
      // A notification's id is a string in the table, so it keeps its slug.
      const out: Record<string, unknown> = { ...r, id: kind === 'notifications' ? r.id : i + 1, slug: r.id }
      for (const field of Object.keys(REFS[kind] ?? {})) if (r[field] !== undefined) out[field] = ref(kind, field, r[field])
      if (kind === 'tasks') out.code = codeOf.get(r.id)
      return out
    })
  }
  return { statements, fixture, objects }
}

if (import.meta.main) {
  const v = JSON.parse(await Bun.file('seed/variants.json').text()) as Variants
  const { statements, fixture, objects } = variantsSql(v)
  if (process.argv[2] === '--r2') {
    // The local bucket only: staging's R2 is the owner's step (Tasko-API #87).
    for (const o of objects) {
      const put = Bun.spawnSync(['npx', 'wrangler', 'r2', 'object', 'put', `tasko-media/${o.key}`, '--file', `seed/media/${o.sample}`, '--local'], { stderr: 'inherit' })
      if (put.exitCode !== 0) throw new Error(`could not put ${o.key}`)
    }
    console.error(`${objects.length} sample files put into the local R2`)
    process.exit(0)
  }
  await Bun.write('seed/variants.sql', `-- Generated by scripts/variants-sql.ts from seed/variants.json. Do not edit.\n${statements.join('\n')}\n`)
  console.error(`seed/variants.sql: ${statements.length} statements`)
  const app = process.argv[2]
  if (app) {
    await Bun.write(`${app}/fixtures/variants.json`, `${JSON.stringify(fixture, null, 2)}\n`)
    console.error(`${app}/fixtures/variants.json written`)
  }
}
