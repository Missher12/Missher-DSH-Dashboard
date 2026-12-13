import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionFolder, foldSession, statusOf, type LogEvent } from '../src/fold.ts'
import { loadWasmUsage } from '../src/usage-wasm.ts'

test('compiled Rust preserves local hours, retries, inherited usage and explicit goal completion', async () => {
  const timeZone = 'Asia/Kathmandu'
  const epoch = Date.parse('2026-11-09T18:14:59Z')
  const header = { id: 'derived', createdAt: epoch, parentSession: 'parent', isSeeded: true }
  const events: LogEvent[] = []
  const add = (type: string, data: unknown, offset: number) => events.push({ seq: events.length, time: epoch + offset, type, data })
  const step = { turn: 1, step: 0 }
  const goal = { id: 'g1', objective: 'Confirm Rust statistics', maxGoalRounds: 4 }
  add('session/title', { title: 'Inherited title' }, -2)
  add('assistant/message', { ...step, usage: { inputTokens: 1000, outputTokens: 0 } }, -1)
  add('goal/change', { goal: { ...goal, phase: 'complete' } }, -1)
  add('turn/start', { turn: 1 }, 0)
  add('user/message', { source: { kind: 'user' } }, 1)
  add('tool/call', { callId: 'call', name: 'read' }, 10)
  add('assistant/attempt', { ...step, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 2, outputTokens: 5 } } }] }, 100)
  add('assistant/message', { ...step, usage: { inputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: 1, outputTokens: 1 } }, 1_000)
  add('assistant/message', { ...step, usage: { inputTokens: -1, outputTokens: 1 } }, 1_100)
  add('llm/retry-started', step, 1_200)
  add('assistant/attempt', { ...step, stream: [] }, 1_300)
  add('llm/retry-started', step, 1_400)
  add('assistant/message', { ...step, usage: { inputTokens: 9, outputTokens: 1 } }, 1_500)
  add('assistant/message', { ...step, step: 1, usage: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 } }, 1_600)
  add('assistant/message', { ...step, step: 2, usage: { inputTokens: 0, cacheReadTokens: null, outputTokens: 0 } }, 1_700)
  add('tool/ptc-dispatch-start', { name: 'read' }, 1_800)
  add('goal/change', { goal: { ...goal, phase: 'active' }, roundsStarted: 1 }, 1_900)
  add('turn/end', { turn: 1, reason: { kind: 'completed' } }, 2_000)
  const fold = createSessionFolder(timeZone, await loadWasmUsage())
  const active = fold(header, events, 3)
  assert.deepEqual(active.lifetime, {
    tokens: { uncachedInput: 15, cacheRead: 3, cacheWrite: 1, output: 2 },
    reported: 3, missing: 2, toolCalls: 2, turns: 1, durationMs: 2_000,
  })
  assert.deepEqual(Object.keys(active.hours), ['2026-11-09T23', '2026-11-10T00'])
  assert.equal(active.hours['2026-11-09T23'].reported, 0)
  assert.equal(active.hours['2026-11-10T00'].reported, 3)
  assert.deepEqual(active.humanDays, ['2026-11-09'])
  assert.equal(statusOf(active, false), 'idle')
  add('goal/change', { goal: { ...goal, phase: 'complete' } }, 2_100)
  const done = fold(header, events, 3)
  assert.equal(statusOf(done, false), 'complete')
  assert.deepEqual(done, foldSession(header, events, timeZone, 3))
  assert.deepEqual(fold({ id: 'empty', createdAt: epoch }, []), foldSession({ id: 'empty', createdAt: epoch }, [], timeZone))
})
