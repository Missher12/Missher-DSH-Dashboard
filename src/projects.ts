import { basename, isAbsolute, sep } from 'node:path'

interface Workspace<EnvironmentId extends string> {
  readonly id: string
  readonly title: string
  readonly sessionIds: readonly string[]
  readonly path?: string
  readonly defaultEnvironmentId?: EnvironmentId
}

export function projectResolver<E extends string>(registry: {
  list(): readonly Workspace<E>[]
  readonly environments?: { mainDirectory(id: E): string }
}) {
  const workspaces = registry.list().map(ws => {
    // DSH 0.4 stores the main directory on the default environment. In 0.3 it was on the workspace.
    let path = ws.path
    if (ws.defaultEnvironmentId && registry.environments) {
      try { path = registry.environments.mainDirectory(ws.defaultEnvironmentId) }
      catch { /* A missing environment must not discard a known session membership. */ }
    }
    const root = typeof path === 'string' && isAbsolute(path) ? path : ''
    return { ws, root, prefix: root.endsWith(sep) ? root : root + sep,
      project: { projectId: String(ws.id), project: ws.title || basename(root) || root || String(ws.id) } }
  }).sort((a, b) => b.root.length - a.root.length)

  // Keep the original longest-path priority, with explicit ownership ahead of any cwd match.
  const owners = new Map<string, typeof workspaces[number]['project']>()
  for (const { ws, project } of workspaces) {
    for (const id of ws.sessionIds) if (!owners.has(id)) owners.set(id, project)
  }
  return (id: string, cwd: string) => owners.get(id)
    ?? workspaces.find(({ root, prefix }) => root && (cwd === root || cwd.startsWith(prefix)))?.project
    ?? { projectId: cwd || '__none', project: cwd ? basename(cwd) || cwd : '' }
}
