import { describe, expect, it } from 'vitest'
import { nextDue, type Repeat } from '../src/repeat'

// The rule's date steps, kept for the schedule's cron (v2-A25, decision 0024).

// Wall-clock times are the team's UTC+7, stored as UTC: 09:00 local is 02:00Z.
const rule = (r: Partial<Repeat>): Repeat => ({ every: 1, unit: 'day', weekdays: [], until: null, count: null, ...r })

describe('nextDue', () => {
  it('steps days, weeks, months and years, keeping the local time', () => {
    expect(nextDue('2026-10-14 02:00:00', rule({ every: 3 }))).toBe('2026-10-17 02:00:00')
    expect(nextDue('2026-10-14 02:00:00', rule({ unit: 'week', every: 2 }))).toBe('2026-10-28 02:00:00')
    expect(nextDue('2026-10-14 02:00:00', rule({ unit: 'month' }))).toBe('2026-11-14 02:00:00')
    expect(nextDue('2026-10-14 02:00:00', rule({ unit: 'year' }))).toBe('2027-10-14 02:00:00')
  })

  it('clamps month ends: Jan 31 → Feb 28, Feb 29 → Feb 28 next year', () => {
    expect(nextDue('2027-01-31 02:00:00', rule({ unit: 'month' }))).toBe('2027-02-28 02:00:00')
    expect(nextDue('2028-02-29 02:00:00', rule({ unit: 'year' }))).toBe('2029-02-28 02:00:00')
  })

  it('weekdays: the next one this week, then [every] weeks on from this Monday', () => {
    const monThu = rule({ unit: 'week', weekdays: [1, 4] })
    expect(nextDue('2026-10-12 02:00:00', monThu), 'Mon → Thu').toBe('2026-10-15 02:00:00')
    expect(nextDue('2026-10-15 02:00:00', monThu), 'Thu → next Mon').toBe('2026-10-19 02:00:00')
    expect(nextDue('2026-10-15 02:00:00', { ...monThu, every: 2 }), 'Thu → Mon in two weeks').toBe('2026-10-26 02:00:00')
  })

  it('works on the local day: 06:00 Monday local is still Sunday in UTC', () => {
    expect(nextDue('2026-10-11 23:00:00', rule({ unit: 'week', weekdays: [1, 3] }))).toBe('2026-10-13 23:00:00')
  })

  it('stops after the count or past the until day', () => {
    expect(nextDue('2026-10-14 02:00:00', rule({ count: 1 }))).toBeNull()
    expect(nextDue('2026-10-14 02:00:00', rule({ count: 2 }))).toBe('2026-10-15 02:00:00')
    expect(nextDue('2026-10-14 02:00:00', rule({ until: '2026-10-15' }))).toBe('2026-10-15 02:00:00')
    expect(nextDue('2026-10-15 02:00:00', rule({ until: '2026-10-15' }))).toBeNull()
  })
})
