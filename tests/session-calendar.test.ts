import { test } from 'node:test'
import assert from 'node:assert/strict'
import { calendar, sessionCalendar } from '../src/fold.ts'

test('session hours match the original parts lookup across wall-clock changes and non-hour offsets', () => {
  const transitions = [
    ['America/New_York', '2026-03-08T07:00:00Z'],
    ['America/New_York', '2026-11-01T06:00:00Z'],
    ['Australia/Lord_Howe', '2026-04-04T15:00:00Z'],
    ['Asia/Kathmandu', '2026-12-31T18:15:00Z'],
    ['Pacific/Apia', '2011-12-30T10:00:00Z'],
    ['Asia/Shanghai', '2026-02-28T16:00:00Z'],
  ]
  for (const [zone, iso] of transitions) {
    const hour = sessionCalendar(zone), expected = calendar(zone)
    for (const delta of [0, -1, 1, -1800000, 1800000, -3600000, 3600000]) {
      const time = Date.parse(iso) + delta
      assert.equal(hour(time), expected(time), zone + ' ' + iso)
    }
  }
})

test('unexpected local date shapes retain the original year and invalid time behavior', () => {
  const hour = sessionCalendar('UTC'), expected = calendar('UTC')
  for (const time of [Date.parse('0098-07-05'), Date.UTC(10101, 2, 1), 0, -1]) {
    assert.equal(hour(time), expected(time))
  }
  assert.throws(() => hour(NaN), RangeError)
})
