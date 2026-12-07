import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { logRow, type NewId } from './activity'
import type { AppEnv } from './auth'
import { notify } from './notifications'
import { assertMember } from './tabs'
import { assertProjectOpen, bad, parseDue, readBody } from './tasks'

const ROLES = ['owner', 'person-in-charge', 'member', 'viewer']
const manages = (role: string | null) => role === 'owner' || role === 'person-in-charge'

const roleIn = (db: D1Database, projectId: number, userId: number) =>
  db.prepare('select role from project_members where project_id = ? and user_id = ?').bind(projectId, userId).first<string>('role')


const ownersOnly = () => new HTTPException(403, { message: 'Only an owner can make or remove an owner' })
/** The owner's own row is locked: no role change, no leaving, until they hand over (0023). */
const handOverFirst = () => new HTTPException(422, { message: 'The owner hands the project over first' })
const ownerByHandover = () => new HTTPException(422, { message: 'A project has one owner: make someone owner by handing it over' })
const notMember = () => new HTTPException(404, { message: 'Not a member of this project' })

function readRole(value: unknown) {
  if (typeof value !== 'string' || !ROLES.includes(value)) throw bad('role must be one of ' + ROLES.join(', '))
  return value
}

/** The project id and the viewer's role in it; 403 unless they can see the project. */
async function viewer(c: Context<AppEnv>) {
  const id = Number(c.req.param('id'))
  const me = c.get('user').id
  await assertMember(c.env.DB, 'project', id, me)
  return { id, me, myRole: await roleIn(c.env.DB, id, me) }
}

/**
 * The project the batch just created. A batch is one transaction, so the
 * newest project is this one.
 */
const JUST_CREATED: NewId = { sql: '(select max(id) from projects)' }

const projectOf = (db: D1Database, id: number) =>
  db.prepare('select name, division_id from projects where id = ?').bind(id).first<{ name: string; division_id: number }>()

/** A guarded `member.*` log row for [user] in [project] (arcbyte decision 0014). */
const memberLog = (c: Context<AppEnv>, project: { id: number; division_id: number }, action: string, user: { id: number; name: string }, changes: Record<string, unknown>) =>
  logRow(
    c.env.DB,
    {
      actor: c.get('user'), action, subject: { type: 'member', id: user.id, label: user.name },
      divisionId: project.division_id, projectId: project.id, targetUserId: user.id, changes,
    },
    true,
  )

/** A division lead: its admin or supervisor, in a division that isn't deleted (0010). */
export async function isLead(db: D1Database, divisionId: number, me: number) {
  const role = await db
    .prepare(
      `select m.role_type from division_members m join divisions d on d.id = m.division_id
       where m.division_id = ? and m.user_id = ? and d.deleted_at is null`,
    )
    .bind(divisionId, me)
    .first<string>('role_type')
  return role === 'admin' || role === 'supervisor'
}

/** `members` of a new project: [{userId, role}], never the owner role or the creator (0023). */
function readMembers(value: unknown, me: number) {
  if (value == null) return []
  if (!Array.isArray(value)) throw bad('members must be a list of {userId, role}')
  const seen = new Set<number>()
  return value.map((m: { userId?: unknown; role?: unknown }) => {
    if (!Number.isInteger(m?.userId)) throw bad('each member needs a userId')
    const userId = m.userId as number
    if (userId === me) throw bad('the creator is already the owner')
    if (seen.has(userId)) throw bad('a member is listed twice')
    seen.add(userId)
    const role = m.role === undefined ? 'member' : readRole(m.role)
    if (role === 'owner') throw ownerByHandover()
    return { userId, role }
  })
}

/** Names of [ids], all of which must be active users: 404 for an unknown one, 422 for an inactive one. */
async function activeUsers(db: D1Database, ids: number[]) {
  if (!ids.length) return new Map<number, string>()
  const { results } = await db
    .prepare(`select id, name, is_active from users where id in (${ids.map(() => '?').join(', ')})`)
    .bind(...ids)
    .all<{ id: number; name: string; is_active: number }>()
  if (results.length < ids.length) throw new HTTPException(404, { message: 'No such user' })
  if (results.some((u) => !u.is_active)) throw new HTTPException(422, { message: 'That user is not active' })
  return new Map(results.map((u) => [u.id, u.name]))
}

export const projects = new Hono<AppEnv>()

/**
 * A division's admin or supervisor creates a project and becomes its owner
 * (arcbyte decision 0010). It starts as `planning`.
 */
projects.post('/', async (c) => {
  const me = c.get('user').id
  const body = await readBody(c)
  const { divisionId, name, description, dueDate } = body
  const members = readMembers(body.members, me)
  if (!Number.isInteger(divisionId)) throw bad('divisionId must be a division id')
  if (typeof name !== 'string' || !name.trim()) throw bad('name must be a non-empty string')
  if (description != null && typeof description !== 'string') throw bad('description must be a string or null')
  if (dueDate != null && !parseDue(dueDate)) throw bad('dueDate must be an ISO 8601 date')

  if (!(await isLead(c.env.DB, divisionId as number, me))) throw new HTTPException(403, { message: 'Only a division admin or supervisor can create a project' })
  const users = await activeUsers(c.env.DB, members.map((m) => m.userId))

  // projects.due_date is a date: keep the day the user picked, not its UTC shift.
  const [project] = await c.env.DB.batch<{ id: number; name: string }>([
    c.env.DB.prepare(
      `insert into projects (name, description, due_date, creator_id, division_id, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, 'planning', datetime('now'), datetime('now')) returning id, name`,
    ).bind(name.trim(), description ?? null, dueDate == null ? null : (dueDate as string).slice(0, 10), me, divisionId),
    c.env.DB.prepare(
      `insert into project_members (project_id, user_id, role, invited_by, created_at, updated_at)
       values (${JUST_CREATED.sql}, ?, 'owner', null, datetime('now'), datetime('now'))`,
    ).bind(me),
    logRow(
      c.env.DB,
      {
        actor: c.get('user'), action: 'project.created', subject: { type: 'project', id: JUST_CREATED, label: name.trim() },
        divisionId: divisionId as number, projectId: JUST_CREATED, changes: { dueDate: dueDate == null ? null : (dueDate as string).slice(0, 10) },
      },
      true,
    ),
    // Members picked in the create sheet (v2-A12): added as by POST /members.
    ...members.flatMap((m) => [
      c.env.DB.prepare(
        `insert into project_members (project_id, user_id, role, invited_by, created_at, updated_at)
         values (${JUST_CREATED.sql}, ?, ?, ?, datetime('now'), datetime('now'))`,
      ).bind(m.userId, m.role, me),
      logRow(c.env.DB, {
        actor: c.get('user'), action: 'member.added', subject: { type: 'member', id: m.userId, label: users.get(m.userId)! },
        divisionId: divisionId as number, projectId: JUST_CREATED, targetUserId: m.userId, changes: { role: m.role },
      }),
    ]),
  ])
  const created = project.results[0]
  if (members.length) {
    await notify(c.env.DB, members.map((m) => m.userId), 'project_member_added', { projectId: created.id, projectName: created.name, actorId: me })
  }
  return c.json({ kind: 'project', ...created, role: 'owner', divisionId }, 201)
})

/**
 * Info (v2-A13): the project, who runs it, and how far along it is. The
 * counts are of top-level tasks that aren't archived; sub-tasks don't count,
 * as on Home (owner, 2026-12-03).
 */
projects.get('/:id{[0-9]+}', async (c) => {
  const { id } = await viewer(c)
  const db = c.env.DB
  const p = (await db
    .prepare(
      `select p.id, p.name, p.status, p.description, p.due_date, d.id division_id, d.name division_name,
         (select count(*) from project_members where project_id = p.id) members
       from projects p join divisions d on d.id = p.division_id where p.id = ?`,
    )
    .bind(id)
    .first<{ id: number; name: string; status: string; description: string | null; due_date: string | null; division_id: number; division_name: string; members: number }>())!
  // The first PIC to join, if there are several.
  const person = (role: string) =>
    db
      .prepare('select u.id, u.name from project_members m join users u on u.id = m.user_id where m.project_id = ? and m.role = ? order by m.id limit 1')
      .bind(id, role)
      .first<{ id: number; name: string }>()
  const { results } = await db
    .prepare('select status, count(*) n from tasks where project_id = ? and parent_id is null and cancelled_date is null group by status')
    .bind(id)
    .all<{ status: string; n: number }>()
  const counts = { waiting: 0, in_progress: 0, review: 0, done: 0 } as Record<string, number>
  for (const r of results) counts[r.status] = r.n
  return c.json({
    id: p.id,
    name: p.name,
    status: p.status,
    description: p.description,
    dueDate: p.due_date,
    division: { id: p.division_id, name: p.division_name },
    owner: await person('owner'),
    personInCharge: await person('person-in-charge'),
    memberCount: p.members,
    counts,
  })
})

/**
 * Edit project (v2-A13): the name, description and due date. The owner and
 * a PIC may, as they run the team (owner, 2026-12-03); a cancelled project
 * is read-only (0029).
 */
projects.patch('/:id{[0-9]+}', async (c) => {
  const { id, myRole } = await viewer(c)
  const body = await readBody(c)
  if (!manages(myRole)) throw new HTTPException(403, { message: 'Only the owner or a person-in-charge can edit the project' })
  const project = (await c.env.DB.prepare('select name, description, due_date, status, division_id from projects where id = ?')
    .bind(id)
    .first<{ name: string; description: string | null; due_date: string | null; status: string; division_id: number }>())!
  await assertProjectOpen(c.env.DB, id)

  const next = { name: project.name, description: project.description, dueDate: project.due_date }
  if ('name' in body) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw bad('name must be a non-empty string')
    next.name = body.name.trim()
  }
  if ('description' in body) {
    if (body.description !== null && typeof body.description !== 'string') throw bad('description must be a string or null')
    next.description = (body.description as string | null)?.trim() || null
  }
  if ('dueDate' in body) {
    if (body.dueDate !== null && !parseDue(body.dueDate)) throw bad('dueDate must be an ISO 8601 date or null')
    // projects.due_date is a date: keep the day picked, not its UTC shift.
    next.dueDate = body.dueDate === null ? null : (body.dueDate as string).slice(0, 10)
  }
  const changes = Object.fromEntries(
    (['name', 'description', 'dueDate'] as const)
      .filter((k) => next[k] !== (k === 'dueDate' ? project.due_date : project[k]))
      .map((k) => [k, [k === 'dueDate' ? project.due_date : project[k], next[k]]]),
  )
  if (Object.keys(changes).length) {
    await c.env.DB.batch([
      c.env.DB.prepare("update projects set name = ?, description = ?, due_date = ?, updated_at = datetime('now') where id = ?").bind(
        next.name,
        next.description,
        next.dueDate,
        id,
      ),
      logRow(c.env.DB, {
        actor: c.get('user'), action: 'project.updated', subject: { type: 'project', id, label: next.name },
        divisionId: project.division_id, projectId: id, changes,
      }),
    ])
  }
  return c.json({ id, ...next })
})

/** A status change by the owner alone (0029), logged as [action]. */
async function setStatus(c: Context<AppEnv>, from: string, to: string, action: string) {
  const { id, myRole } = await viewer(c)
  if (myRole !== 'owner') throw new HTTPException(403, { message: 'Only the owner can do this' })
  const project = (await projectOf(c.env.DB, id))!
  const [{ meta }] = await c.env.DB.batch([
    c.env.DB.prepare(`update projects set status = ?, updated_at = datetime('now') where id = ? and status ${from}`).bind(to, id),
    logRow(c.env.DB, { actor: c.get('user'), action, subject: { type: 'project', id, label: project.name }, divisionId: project.division_id, projectId: id }, true),
  ])
  if (!meta.changes) throw new HTTPException(409, { message: to === 'cancelled' ? 'The project is already cancelled' : 'The project is not cancelled' })
  return c.json({ id, status: to })
}

/**
 * Cancel (0029): the owner only. The project turns read-only, open tasks
 * keep their status, and it leaves Home (/tabs). Reopening is for the web.
 */
projects.post('/:id{[0-9]+}/cancel', (c) => setStatus(c, "!= 'cancelled'", 'cancelled', 'project.cancelled'))
projects.post('/:id{[0-9]+}/reopen', (c) => setStatus(c, "= 'cancelled'", 'in_progress', 'project.reopened'))

const COPY_MODES = ['tasks', 'team', 'assignees']

/**
 * Duplicate (0029): a division lead copies the project. The cloner owns the
 * copy. Every task that isn't archived comes along, sub-tasks under their
 * parent, each `waiting` with no due date and nothing attached. `team` also
 * copies the members and their roles (the old owner as a member);
 * `assignees` also keeps each task's assignee who is a member. Reviewers
 * aren't copied: who reviews follows the copy's roles (0040).
 */
projects.post('/:id{[0-9]+}/clone', async (c) => {
  const { id, me } = await viewer(c)
  const body = await readBody(c)
  const { name, description, dueDate, copy } = body
  if (typeof name !== 'string' || !name.trim()) throw bad('name must be a non-empty string')
  if (description != null && typeof description !== 'string') throw bad('description must be a string or null')
  if (dueDate != null && !parseDue(dueDate)) throw bad('dueDate must be an ISO 8601 date')
  if (typeof copy !== 'string' || !COPY_MODES.includes(copy)) throw bad('copy must be one of ' + COPY_MODES.join(', '))
  const source = (await projectOf(c.env.DB, id))!
  if (!(await isLead(c.env.DB, source.division_id, me))) throw new HTTPException(403, { message: 'Only a division admin or supervisor can duplicate a project' })

  const db = c.env.DB
  // Live tasks, each parent followed by its live sub-tasks: a sub-task's new
  // parent is then the newest top-level task in the copy.
  const { results: live } = await db
    .prepare(
      `select t.id, t.parent_id from tasks t left join tasks p on p.id = t.parent_id
       where t.project_id = ? and t.cancelled_date is null and (t.parent_id is null or p.cancelled_date is null)
       order by coalesce(t.parent_id, t.id), t.parent_id is not null, t.id`,
    )
    .bind(id)
    .all<{ id: number; parent_id: number | null }>()
  const kept = (column: string) =>
    copy === 'assignees'
      ? `case when exists (select 1 from project_members m where m.project_id = ${JUST_CREATED.sql} and m.user_id = src.${column}) then src.${column} end`
      : 'null'
  const copyTask = (t: { id: number; parent_id: number | null }) =>
    db
      .prepare(
        `insert into tasks (code, division_id, project_id, parent_id, creator_id, assignee_id, name, description, priority_level,
           status, due_date, required_proof_type, created_at, updated_at)
         select d.prefix || '-' || printf('%04d', 1 + coalesce(
             (select max(cast(substr(x.code, length(d.prefix) + 2) as integer)) from tasks x where substr(x.code, 1, length(d.prefix) + 1) = d.prefix || '-'), 0)),
           src.division_id, ${JUST_CREATED.sql},
           ${t.parent_id === null ? 'null' : `(select max(n.id) from tasks n where n.project_id = ${JUST_CREATED.sql} and n.parent_id is null)`},
           ?2, ${kept('assignee_id')}, src.name, src.description, src.priority_level,
           'waiting', null, src.required_proof_type, datetime('now'), datetime('now')
         from tasks src join divisions d on d.id = src.division_id where src.id = ?1`,
      )
      .bind(t.id, me)

  const [project] = await db.batch<{ id: number; name: string }>([
    db.prepare(
      `insert into projects (name, description, due_date, creator_id, division_id, status, created_at, updated_at)
       values (?, ?, ?, ?, ?, 'planning', datetime('now'), datetime('now')) returning id, name`,
    ).bind(name.trim(), description?.toString().trim() || null, dueDate == null ? null : (dueDate as string).slice(0, 10), me, source.division_id),
    db.prepare(
      `insert into project_members (project_id, user_id, role, invited_by, created_at, updated_at)
       values (${JUST_CREATED.sql}, ?, 'owner', null, datetime('now'), datetime('now'))`,
    ).bind(me),
    ...(copy === 'tasks'
      ? []
      : [
          db.prepare(
            `insert into project_members (project_id, user_id, role, invited_by, created_at, updated_at)
             select ${JUST_CREATED.sql}, user_id, case role when 'owner' then 'member' else role end, ?2, datetime('now'), datetime('now')
             from project_members where project_id = ?1 and user_id != ?2`,
          ).bind(id, me),
        ]),
    ...live.map(copyTask),
    logRow(db, {
      actor: c.get('user'), action: 'project.created', subject: { type: 'project', id: JUST_CREATED, label: name.trim() },
      divisionId: source.division_id, projectId: JUST_CREATED, changes: { clonedFrom: id, copy },
    }),
  ])
  const created = project.results[0]
  if (copy !== 'tasks') {
    const { results: team } = await db.prepare('select user_id from project_members where project_id = ? and user_id != ?').bind(created.id, me).all<{ user_id: number }>()
    if (team.length) await notify(db, team.map((m) => m.user_id), 'project_member_added', { projectId: created.id, projectName: created.name, actorId: me })
  }
  return c.json({ kind: 'project', ...created, role: 'owner', divisionId: source.division_id }, 201)
})

/** An owner or person-in-charge adds someone directly; there is no invitation step (decision 0010). */
projects.post('/:id{[0-9]+}/members', async (c) => {
  const { id, me, myRole } = await viewer(c)
  const body = await readBody(c)
  if (!Number.isInteger(body.userId)) throw bad('userId must be a user id')
  const role = 'role' in body ? readRole(body.role) : 'member'
  if (!manages(myRole)) throw new HTTPException(403, { message: 'Only an owner or person-in-charge can add members' })
  await assertProjectOpen(c.env.DB, id)
  if (role === 'owner') throw myRole === 'owner' ? ownerByHandover() : ownersOnly()

  const user = await c.env.DB.prepare('select id, name, is_active from users where id = ?').bind(body.userId).first<{ id: number; name: string; is_active: number }>()
  if (!user) throw new HTTPException(404, { message: 'No such user' })
  if (!user.is_active) throw new HTTPException(422, { message: 'That user is not active' })
  const project = (await projectOf(c.env.DB, id))!
  const [{ meta }] = await c.env.DB.batch([
    c.env.DB.prepare(
      `insert or ignore into project_members (project_id, user_id, role, invited_by, created_at, updated_at)
       values (?, ?, ?, ?, datetime('now'), datetime('now'))`,
    ).bind(id, user.id, role, me),
    memberLog(c, { ...project, id }, 'member.added', user, { role }),
  ])
  if (!meta.changes) throw new HTTPException(409, { message: 'Already a member' })

  await notify(c.env.DB, [user.id], 'project_member_added', { projectId: id, projectName: project.name, actorId: me })
  return c.json({ user: { id: user.id, name: user.name }, role }, 201)
})

projects.patch('/:id{[0-9]+}/members/:userId{[0-9]+}', async (c) => {
  const { id, myRole } = await viewer(c)
  const userId = Number(c.req.param('userId'))
  const role = readRole((await readBody(c)).role)
  if (!manages(myRole)) throw new HTTPException(403, { message: 'Only an owner or person-in-charge can change roles' })
  await assertProjectOpen(c.env.DB, id)
  const current = await roleIn(c.env.DB, id, userId)
  if (current === null) throw notMember()
  if ((role === 'owner' || current === 'owner') && myRole !== 'owner') throw ownersOnly()
  if (current === 'owner') throw handOverFirst()
  const name = (await c.env.DB.prepare('select name from users where id = ?').bind(userId).first<string>('name'))!
  const project = { ...(await projectOf(c.env.DB, id))!, id }
  if (role === 'owner') {
    // A handover (0023): the old owner steps down first, so the one-owner
    // index holds; the new one goes up only if that happened, so two
    // handovers at once can't both win.
    const me = c.get('user')
    const [, up] = await c.env.DB.batch([
      c.env.DB.prepare("update project_members set role = 'member', updated_at = datetime('now') where project_id = ? and user_id = ? and role = 'owner'").bind(id, me.id),
      c.env.DB.prepare("update project_members set role = 'owner', updated_at = datetime('now') where project_id = ? and user_id = ? and changes() = 1").bind(id, userId),
      memberLog(c, project, 'member.role_changed', { id: userId, name }, { role: [current, 'owner'] }),
      logRow(c.env.DB, {
        actor: me, action: 'member.role_changed', subject: { type: 'member', id: me.id, label: me.name },
        divisionId: project.division_id, projectId: id, targetUserId: me.id, changes: { role: ['owner', 'member'] },
      }),
    ])
    if (!up.meta.changes) throw new HTTPException(409, { message: 'The project was handed over meanwhile' })
    return c.json({ user: { id: userId, name }, role })
  }
  await c.env.DB.batch([
    c.env.DB.prepare("update project_members set role = ?3, updated_at = datetime('now') where project_id = ?1 and user_id = ?2").bind(id, userId, role),
    ...(role === current ? [] : [memberLog(c, project, 'member.role_changed', { id: userId, name }, { role: [current, role] })]),
  ])
  return c.json({ user: { id: userId, name }, role })
})

/**
 * A manager removes someone, or anyone removes themselves (leaving). Their
 * not-yet-started or in-progress tasks in the project lose their assignee;
 * tasks in review keep it (decision 0010).
 */
projects.delete('/:id{[0-9]+}/members/:userId{[0-9]+}', async (c) => {
  const { id, me, myRole } = await viewer(c)
  const userId = Number(c.req.param('userId'))
  const self = userId === me
  if (!self && !manages(myRole)) throw new HTTPException(403, { message: 'Only an owner or person-in-charge can remove members' })
  await assertProjectOpen(c.env.DB, id)
  const current = self ? myRole : await roleIn(c.env.DB, id, userId)
  if (current === null) throw notMember()
  if (!self && current === 'owner' && myRole !== 'owner') throw ownersOnly()
  if (current === 'owner') throw handOverFirst()

  const name = (await c.env.DB.prepare('select name from users where id = ?').bind(userId).first<string>('name'))!
  const project = { ...(await projectOf(c.env.DB, id))!, id }
  // ponytail: read before the batch, so a task assigned to them meanwhile is unassigned but not logged.
  const { results: open } = await c.env.DB.prepare(
    `select id, name from tasks where project_id = ? and assignee_id = ? and status in ('todo', 'waiting', 'in_progress')`,
  )
    .bind(id, userId)
    .all<{ id: number; name: string }>()
  const unassigned = open.map((t) =>
    logRow(
      c.env.DB,
      {
        actor: c.get('user'), action: 'task.unassigned', subject: { type: 'task', id: t.id, label: t.name },
        divisionId: project.division_id, projectId: id, targetUserId: userId, changes: { assigneeId: [userId, null], assigneeName: name },
      },
      true,
    ),
  )
  const [removed] = await c.env.DB.batch([
    c.env.DB.prepare('delete from project_members where project_id = ?1 and user_id = ?2').bind(id, userId),
    // The log rows follow the delete; then the unassign.
    memberLog(c, project, self ? 'member.left' : 'member.removed', { id: userId, name }, { role: current, unassignedTaskIds: open.map((t) => t.id) }),
    ...unassigned,
    // Runs only if the delete did: the guard sees the row gone.
    c.env.DB.prepare(
      `update tasks set assignee_id = null, updated_at = datetime('now')
       where project_id = ?1 and assignee_id = ?2 and status in ('todo', 'waiting', 'in_progress')
         and not exists (select 1 from project_members where project_id = ?1 and user_id = ?2)`,
    ).bind(id, userId),
  ])
  if (!removed.meta.changes) throw notMember()
  return c.body(null, 204)
})
