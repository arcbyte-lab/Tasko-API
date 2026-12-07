/**
 * A recurring rule's date steps (arcbyte decision 0024). Since v2-A22 the rule
 * lives on a schedule (`recurring_tasks`), not on a task; the schedule routes
 * (v2-A24) and the cron (v2-A25) build on this. `count` is how many
 * occurrences are left, this one included; `until` is the last local day one
 * may fall on.
 */
export type Repeat = {
  every: number
  unit: 'day' | 'week' | 'month' | 'year'
  weekdays: number[]
  until: string | null
  count: number | null
}

// ponytail: the team's day is fixed UTC+7, as in seed.sql; take the zone from the task's creator if the team spans zones.
const OFFSET = 7 * 3600_000

/**
 * The next due date after [due] (D1's UTC `YYYY-MM-DD HH:MM:SS`), or null when
 * the rule has run out. Worked out on the team's wall clock, so the time of
 * day and the weekday stay put. Month ends clamp: Jan 31 + 1 month is Feb 28.
 */
export function nextDue(due: string, r: Repeat): string | null {
  if (r.count !== null && r.count <= 1) return null
  const d = new Date(Date.parse(due.replace(' ', 'T') + 'Z') + OFFSET)
  const addDays = (n: number) => d.setUTCDate(d.getUTCDate() + n)
  if (r.unit === 'day') addDays(r.every)
  else if (r.unit === 'week' && r.weekdays.length) {
    const today = d.getUTCDay() || 7
    const later = r.weekdays.find((w) => w > today)
    // A later weekday in this week comes first; past the last, jump [every] weeks from this Monday.
    if (later) addDays(later - today)
    else addDays(7 * r.every - (today - 1) + (r.weekdays[0] - 1))
  } else if (r.unit === 'week') addDays(7 * r.every)
  else {
    const months = r.unit === 'month' ? r.every : 12 * r.every
    const day = d.getUTCDate()
    d.setUTCDate(1)
    d.setUTCMonth(d.getUTCMonth() + months)
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
    d.setUTCDate(Math.min(day, last))
  }
  if (r.until !== null && d.toISOString().slice(0, 10) > r.until) return null
  return new Date(d.getTime() - OFFSET).toISOString().slice(0, 19).replace('T', ' ')
}
