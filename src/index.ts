import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IncomingMessage } from 'node:http'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute, join, sep } from 'node:path'
import { addUsage, sessionCalendar, createSessionFolder, readTicket, statusOf, tokenKeys, tokenTotal, zeroTokens, zeroUsage, type SessionFolder } from './fold.ts'
import { loadCache, saveCache } from './cache.ts'
import { registerCustomization } from './customization.ts'
import { LegacyUsageKeyError, loadWasmUsage } from './usage-wasm.ts'
import type { DashboardRow, FoldedSession, Snapshot, Ticket, Tokens, UsageHistory } from './types.ts'

export const name = 'missher-dashboard'
export const inject = ['agents', 'sessionPersistence', 'workspaceRegistry', 'webServer']
const cacheHitBatchSize = 64

export function allowedRequest(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  return (host === `127.0.0.1:${port}` || host === `localhost:${port}`) && req.headers['x-dsh-dashboard'] === '1'
    && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}

// Host revision strings are only comparable within a service instance.
async function jsonlRevision(snapshot?: SessionPersistenceSnapshot): Promise<string | undefined> {
  const location = snapshot?.location
  if (snapshot?.formatStatus !== 'current' || location?.kind !== 'jsonl' || !isAbsolute(location.path)) return
  try {
    const info = await stat(location.path, { bigint: true })
    if (info.isFile()) {
      const { dev, ino, size, mtimeNs, ctimeNs } = info
      return JSON.stringify([location.path, [dev, ino, size, mtimeNs, ctimeNs].join(':')])
    }
  } catch { /* A missing or inaccessible artifact must be checked by the Host. */ }
}

export class DashboardReader {
  private cache = new Map<string, { revision: string; row: FoldedSession; fileRevision?: string }>()
  private failed = new Set<string>()
  private tickets: Ticket[] = []
  private superagent: Snapshot['superagent'] = 'unavailable'
  private ticketLifetime?: AbortSignal
  private ticketScan?: Promise<void>
  private lastTicketScan = 0
  private scan?: Promise<void>
  private lastScanFinished = 0
  private totalSessions = 0
  private scanned = 0
  private readError = false
  private cacheError = false
  private cacheFile?: string
  private ready: Promise<void>
  private updatedAt = 0
  private cachedAt?: number
  private needsSave = true
  private lifetime = new AbortController()
  private timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  private localHour = sessionCalendar(this.timeZone)
  private fallbackFold = createSessionFolder(this.localHour)
  private sessionFolder?: Promise<SessionFolder>
  private ctx: Context
  constructor(ctx: Context) {
    this.ctx = ctx
    const profile = ctx.get('profileContext') as { dir?: string } | undefined
    if (typeof profile?.dir === 'string' && isAbsolute(profile.dir)) this.cacheFile = join(profile.dir, '.dsh-dashboard', 'cache-v1.json')
    else this.cacheError = true
    this.ready = this.restore()
  }
  async dispose() {
    this.lifetime.abort()
    await Promise.all([this.ready, this.scan, this.ticketScan])
    this.cache.clear()
  }

  private async restore(): Promise<void> {
    if (!this.cacheFile) return
    const saved = await loadCache(this.cacheFile, this.timeZone)
    if (!saved || this.lifetime.signal.aborted) return
    for (const row of saved.rows) this.cache.set(row.id, {
      revision: '', row, fileRevision: saved.fileRevisions?.[row.id],
    })
    this.needsSave = false
    this.tickets = saved.tickets
    this.totalSessions = saved.rows.length; this.updatedAt = this.cachedAt = saved.updatedAt
  }

  private refreshTickets(now: number): void {
    // Cordis get() only returns the active service, without adding an injection dependency.
    const sourceLifetime = (this.ctx.get('orchestrator') as { lifetime: AbortSignal } | undefined)?.lifetime
    const lifetime = sourceLifetime?.aborted ? undefined : sourceLifetime
    if (lifetime !== this.ticketLifetime) {
      this.ticketLifetime = lifetime
      this.superagent = 'unavailable'
      this.lastTicketScan = 0
    }
    const port = this.ctx.webServer.port
    if (!lifetime || !port || this.ticketScan || now - this.lastTicketScan < 4000) return
    this.lastTicketScan = now
    this.ticketScan = this.readTickets(port, lifetime).finally(() => { this.ticketScan = undefined })
  }

  private async readTickets(port: number, lifetime: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([this.lifetime.signal, lifetime])
    const current = () => !signal.aborted && this.ticketLifetime === lifetime
    const tickets = new Map<string, Ticket>()
    try {
      for (const state of ['open', 'ended']) {
        let offset: number | null = 0
        while (offset !== null) {
          const response = await fetch(`http://127.0.0.1:${port}/orchestrator/api/tickets?state=${state}&offset=${offset}&limit=1000`, {
            headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) })
          if (response.status === 404) {
            if (current()) this.superagent = 'unavailable'
            return
          }
          if (!response.ok) throw new Error('Superagent unavailable')
          const page = await response.json() as { items: unknown[]; next_offset: number | null }
          if (!Array.isArray(page.items)) throw new Error('Invalid task page')
          for (const item of page.items) { const ticket = readTicket(item); if (ticket) tickets.set(ticket.id, ticket) }
          const next = page.next_offset
          if (next !== null && (!Number.isSafeInteger(next) || next <= offset)) throw new Error('Invalid task cursor')
          offset = next
        }
      }
      if (!current()) return
      const next = [...tickets.values()]
      if (JSON.stringify(next) !== JSON.stringify(this.tickets)) this.needsSave = true
      this.tickets = next; this.superagent = 'available'
    } catch {
      if (current() && this.superagent === 'available') this.superagent = 'partial'
    }
  }

  private async loadSessionFolder(): Promise<SessionFolder> {
    try {
      const fold = createSessionFolder(this.localHour, await loadWasmUsage())
      let usable = true
      return (header, events, inheritedEventCount) => {
        if (usable) {
          try { return fold(header, events, inheritedEventCount) }
          catch (error) {
            if (!(error instanceof LegacyUsageKeyError)) {
              if (!(error instanceof WebAssembly.RuntimeError)) throw error
              usable = false
              console.warn('[missher-dashboard] Rust usage module stopped. Using TypeScript.')
            }
          }
        }
        return this.fallbackFold(header, events, inheritedEventCount)
      }
    } catch {
      console.warn('[missher-dashboard] Rust usage module unavailable. Using TypeScript.')
      return this.fallbackFold
    }
  }

  private async refresh(): Promise<void> {
    const signal = this.lifetime.signal
    try {
      const stored = await this.ctx.sessionPersistence.list({ signal })
      const live = new Map(this.ctx.agents.list().map(agent => [String(agent.id), agent]))
      const entries = new Map<string, { header: SessionPersistenceSnapshot['header']; revision: string; stored?: SessionPersistenceSnapshot }>(
        stored.map(item => [String(item.header.id), { header: item.header, revision: String(item.revision), stored: item }]),
      )
      for (const [id, agent] of live) entries.set(id, { header: agent.session.header, revision: `live:${agent.session.seq}` })
      this.totalSessions = entries.size; this.scanned = 0
      const queue = [...entries.values()].sort((a, b) => Number(live.has(String(b.header.id))) - Number(live.has(String(a.header.id))) || b.header.createdAt - a.header.createdAt)
      const worker = async () => {
        let cacheHitsInBatch = 0
        while (queue.length && !signal.aborted) {
          const entry = queue.shift()!, id = String(entry.header.id)
          let cacheHit = false
          try {
            const previous = this.cache.get(id), agent = this.ctx.agents.get(entry.header.id)
            const revision = agent ? `live:${agent.session.header.createdAt}:${agent.session.seq}` : `${entry.header.createdAt}:${entry.revision}`
            cacheHit = previous?.revision === revision && !this.failed.has(id)
            if (!cacheHit) {
              const file = agent ? undefined : await jsonlRevision(entry.stored)
              if (file !== undefined && previous?.revision === '' && previous.fileRevision === file && !this.failed.has(id)) {
                this.cache.set(id, { ...previous, revision })
                cacheHit = true
              } else {
                const fold = await (this.sessionFolder ??= this.loadSessionFolder())
                if (signal.aborted) break
                let row: FoldedSession
                let fileRevision: string | undefined
                if (agent) row = fold(agent.session.header, agent.session.snapshotEvents(), agent.session.inheritedEventCount)
                else {
                  const handle = await this.ctx.sessionPersistence.open(entry.header.id, 'read', { signal })
                  try { row = fold(handle.header, (await handle.read(0, undefined, { signal })).events, handle.inheritedEventCount) }
                  finally { await handle.close() }
                  // Reuse a fold after restart only if the published artifact stayed stable throughout the read.
                  if (file !== undefined && await jsonlRevision(entry.stored) === file && !this.ctx.agents.get(entry.header.id)) {
                    fileRevision = file
                  }
                }
                if (!signal.aborted) { this.cache.set(id, { revision, row, fileRevision }); this.needsSave = true }
              }
            }
            this.failed.delete(id)
          } catch {
            if (signal.aborted) break
            this.failed.add(id)
            if (!this.cache.has(id)) this.cache.set(id, { revision: '', row: this.fallbackFold(entry.header, []) })
          }
          this.scanned++
          // Yield after each fold, and periodically while checking cached revisions.
          if (cacheHit && ++cacheHitsInBatch < cacheHitBatchSize) continue
          cacheHitsInBatch = 0
          await new Promise(resolve => setTimeout(resolve, 0))
        }
      }
      await Promise.all([worker(), worker()])
      for (const id of this.cache.keys()) if (!entries.has(id)) { this.cache.delete(id); this.failed.delete(id); this.needsSave = true }
      this.readError = false
    } catch { if (!signal.aborted) this.readError = true }
    if (!signal.aborted && !this.readError && !this.failed.size) {
      this.updatedAt = Date.now(); this.cachedAt = undefined
      if (this.needsSave && this.cacheFile) {
        this.needsSave = false
        try {
          await saveCache(this.cacheFile, { version: 1, timeZone: this.timeZone, updatedAt: this.updatedAt,
            rows: [...this.cache.values()].map(value => value.row),
            fileRevisions: Object.fromEntries([...this.cache].flatMap(([id, value]) => value.fileRevision === undefined ? [] : [[id, value.fileRevision]])),
            tickets: this.tickets, superagent: this.superagent })
          this.cacheError = false
        } catch { this.needsSave = true; this.cacheError = true }
      }
    }
  }

  async snapshot(days: number, force = false): Promise<Snapshot & { readError: boolean }> {
    await this.ready
    const now = Date.now()
    if (!this.lifetime.signal.aborted) {
      this.refreshTickets(now)
      if (!this.scan && (force || now - this.lastScanFinished >= 4000)) {
        this.scan = this.refresh().finally(() => {
          this.lastScanFinished = Date.now()
          this.scan = undefined
        })
      }
    }
    const today = this.localHour(now).slice(0, 10)
    const fromDate = new Date(Date.parse(`${today}T12:00:00Z`) - (days - 1) * 86400000).toISOString().slice(0, 10)
    const workspaces = this.ctx.workspaceRegistry.list().slice().sort((a, b) => b.path.length - a.path.length)
    const archived = new Set<string>(this.ctx.workspaceRegistry.archivedSessionIds)
    const tickets = new Map(this.tickets.filter(t => t.sessionId).map(t => [t.sessionId, t]))
    const rows: DashboardRow[] = []
    const history = new Map<string, Omit<UsageHistory, 'humanDays'> & { humanDays: Set<string> | null }>()
    const projectOf = (id: string, cwd: string) => {
      const ws = workspaces.find(ws => ws.sessionIds.includes(id as SessionId)) ?? workspaces.find(ws => cwd === ws.path || cwd.startsWith(`${ws.path}${sep}`))
      return ws ? { projectId: String(ws.id), project: ws.title || basename(ws.path) } : { projectId: cwd || '__none', project: cwd ? basename(cwd) || cwd : '' }
    }
    const makeRow = (row: FoldedSession, ticket?: Ticket): DashboardRow => {
      const { hours, lifetime, humanDays, ...facts } = row
      const cwd = row.cwd || ticket?.directory || '', project = projectOf(row.id, cwd), isArchived = archived.has(row.id)
      const kind = ticket || ['dsh-superagent-worker', 'dsh-superagent-router'].includes(row.agentPreset ?? '') ? 'superagent' : row.origin === 'subagent' ? 'subagent' : 'session'
      const groupKey = Number(isArchived) + ':' + project.projectId
      let group
      if (kind !== 'superagent' && !this.failed.has(row.id)) {
        group = history.get(groupKey) ?? { projectId: project.projectId, archived: isArchived, days: {} as Record<string, number>, hours: Array<number | null>(24).fill(null), longestMs: null, humanDays: new Set<string>() }
        history.set(groupKey, group)
        if (!humanDays) group.humanDays = null
        else if (group.humanDays) for (const day of humanDays) group.humanDays.add(day)
        if (lifetime.turns) group.longestMs = Math.max(group.longestMs ?? 0, lifetime.durationMs)
      }
      const usage = zeroUsage(), series: Record<string, Tokens> = {}, toolsSeries: Record<string, number> = {}
      const activeHours: string[] = [], hourlyTokens: Record<string, number> = {}
      for (const [hour, value] of Object.entries(hours)) {
        const date = hour.slice(0, 10)
        if (date > today) continue
        const tokens = value.reported > 0 ? tokenTotal(value.tokens) : null
        if (group && tokens !== null) {
          group.days[date] = (group.days[date] ?? 0) + tokens
          if (date === today) { const h = Number(hour.slice(11)); group.hours[h] = (group.hours[h] ?? 0) + tokens }
        }
        if (date < fromDate) continue
        activeHours.push(hour)
        if (tokens !== null) hourlyTokens[hour] = tokens
        addUsage(usage, value)
        const key = days === 1 ? hour : date, bucket = series[key] ??= zeroTokens()
        for (const k of tokenKeys) bucket[k] += value.tokens[k]
        toolsSeries[key] = (toolsSeries[key] ?? 0) + value.toolCalls
      }
      const agent = this.ctx.agents.get(row.id as SessionId), running = agent?.status === 'running'
      return { ...facts, cwd, title: ticket?.title || row.title, updatedAt: Math.max(row.updatedAt, ticket?.updatedAt ?? 0),
        ...project, kind, status: this.failed.has(row.id) && !agent ? 'unknown' : statusOf(row, running, ticket), running, live: !!agent, archived: isArchived, ticket,
        lifetimeTokens: tokenTotal(lifetime.tokens), usage, activeHours, hourlyTokens, series, toolsSeries,
        ...(this.failed.has(row.id) ? { unavailable: true } : {}) }
    }
    for (const { row } of this.cache.values()) rows.push(makeRow(row, tickets.get(row.id)))
    if (this.superagent !== 'unavailable') {
      for (const ticket of this.tickets) {
        if (ticket.sessionId && this.cache.has(ticket.sessionId)) continue
        const id = ticket.sessionId || `ticket:${ticket.id}`
        const row = makeRow(this.fallbackFold({ id, createdAt: ticket.updatedAt, cwd: ticket.directory }, []), ticket)
        row.lifetimeTokens = null
        if (ticket.sessionId) row.unavailable = true
        rows.push(row)
      }
    }
    return { generatedAt: this.updatedAt || now, cachedAt: this.cachedAt, cacheError: this.cacheError,
      timeZone: this.timeZone, today, fromDate, days, scanned: this.scanned, totalSessions: this.totalSessions,
      failedSessions: this.failed.size, scanning: !!this.scan, superagent: this.superagent, rows, readError: this.readError,
      usageHistory: [...history.values()].map(group => ({ ...group, humanDays: group.humanDays ? [...group.humanDays] : null })) }
  }
}

export function apply(ctx: Context): void {
  const reader = new DashboardReader(ctx)
  registerCustomization(ctx, req => allowedRequest(req, ctx.webServer.port ?? -1))
  ctx.effect(() => () => reader.dispose())
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/dsh-dashboard/api/snapshot', handler: async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    if (!allowedRequest(req, ctx.webServer.port ?? -1)) { res.writeHead(403); res.end('{"error":"Forbidden"}'); return }
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); res.writeHead(405); res.end('{"error":"Read only"}'); return }
    const params = new URL(req.url!, 'http://localhost').searchParams
    const days = Number(params.get('days') ?? 1)
    if (![1, 7, 30].includes(days)) { res.writeHead(400); res.end('{"error":"Invalid range"}'); return }
    try { const payload = JSON.stringify(await reader.snapshot(days, params.get('refresh') === '1')); res.writeHead(200); res.end(payload) }
    catch { if (!res.headersSent) res.writeHead(500); res.end('{"error":"Snapshot unavailable"}') }
  } }))
}
