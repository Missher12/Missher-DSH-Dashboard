import { readFile } from 'node:fs/promises'
import type { SessionUsage, StartSessionUsage } from './fold.ts'
import type { Usage } from './types.ts'

interface UsageExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  usage_abi_version(): number
  start_usage(): void
  start_turn(turn: number, at: number): void
  end_turn(turn: number, at: number): void
  record_tool(at: number): void
  start_retry(turn: number, step: number): void
  record_sample(turn: number, step: number, at: number, input: number, read: number, write: number, output: number): void
  finish_usage(): number
}

export class LegacyUsageKeyError extends Error {}

function sessionKey(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new LegacyUsageKeyError('Unsupported turn or step identifier')
  return value
}

const numeric = (value: unknown) => typeof value === 'number' ? value : NaN
const usageFields = 9
function readUsage(view: DataView, index: number): Usage {
  const offset = index * usageFields
  const field = (position: number) => view.getFloat64((offset + position) * Float64Array.BYTES_PER_ELEMENT, true)
  return {
    tokens: { uncachedInput: field(0), cacheRead: field(1), cacheWrite: field(2), output: field(3) },
    reported: field(4), missing: field(5), toolCalls: field(6), turns: field(7), durationMs: field(8),
  }
}

export async function loadWasmUsage(file = new URL('../lib/session-usage.wasm', import.meta.url)): Promise<StartSessionUsage> {
  const names: string[] = []
  const indices = new Map<string, number>()
  let localHour: (time: number) => string
  const hourIndex = (at: number) => {
    const name = localHour(at)
    const previous = indices.get(name)
    if (previous !== undefined) return previous
    const index = names.length
    indices.set(name, index)
    names.push(name)
    return index
  }
  const { instance } = await WebAssembly.instantiate(await readFile(file), { dashboard: { hour_index: hourIndex } })
  const wasm = instance.exports as UsageExports
  if (!(wasm.memory instanceof WebAssembly.Memory) || wasm.usage_abi_version() !== 1) {
    throw new Error('Incompatible dashboard usage module')
  }
  const usage: SessionUsage = {
    turnStarted(turn, at) { wasm.start_turn(sessionKey(turn), at) },
    turnEnded(turn, at) { wasm.end_turn(sessionKey(turn), at) },
    toolCalled(at) { wasm.record_tool(at) },
    retryStarted(turn, step) { wasm.start_retry(sessionKey(turn), sessionKey(step)) },
    sample(turn, step, at, value) {
      const fields = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
      wasm.record_sample(sessionKey(turn), sessionKey(step), at,
        numeric(fields?.inputTokens), numeric(fields?.cacheReadTokens ?? 0),
        numeric(fields?.cacheWriteTokens ?? 0), numeric(fields?.outputTokens))
    },
    finish() {
      const offset = wasm.finish_usage() >>> 0
      const view = new DataView(wasm.memory.buffer, offset, (names.length + 1) * usageFields * Float64Array.BYTES_PER_ELEMENT)
      const hours: Record<string, Usage> = {}
      for (const [index, name] of names.entries()) hours[name] = readUsage(view, index)
      return { hours, lifetime: readUsage(view, names.length) }
    },
  }
  // Each complete fold is synchronous, including the host calendar callback.
  return hour => {
    localHour = hour
    names.length = 0
    indices.clear()
    wasm.start_usage()
    return usage
  }
}
