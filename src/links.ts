// Task <-> workspace links, stored per account. Agent state comes from Orca's workspace list. A link
// whose workspace is missing is `gone` and the panel hides it; it is kept, because a workspace on an
// SSH host that is offline is missing from the list too.
import type { OrcaWorkerApi } from 'orca/worker'
import { scopeKey } from './account.ts'
import type { Account, AgentState, LinkView } from './protocol.ts'

export type Link = {
  taskId: number
  taskName: string
  url: string
  workspaceId: string
  projectId: string
  hostId: string | null
  agent: string
  createdAt: number
}

const LINKS = 'links'

export async function readLinks(orca: OrcaWorkerApi, account: Account): Promise<Link[]> {
  const value = await orca.storage.get(scopeKey(account, LINKS))
  return Array.isArray(value) ? (value as Link[]) : []
}

let storageWrites: Promise<unknown> = Promise.resolve()

/** Read, change and write one at a time: two Starts at once would otherwise drop one of their writes. */
export function serialized<T>(write: () => Promise<T>): Promise<T> {
  const next = storageWrites.then(write)
  storageWrites = next.catch(() => undefined)
  return next
}

export function updateLinks(orca: OrcaWorkerApi, account: Account, change: (links: Link[]) => Link[]): Promise<void> {
  return serialized(async () => orca.storage.set(scopeKey(account, LINKS), change(await readLinks(orca, account))))
}

type WorkspaceRow = {
  id: string
  name: string
  branch: string | null
  status?: { state: 'working' | 'permission' | 'done' | 'active' | 'inactive'; lastActivityAt: number | null }
}

/** `truncated`: Orca listed only part of the workspaces, so a missing one may still exist. */
export async function workspaceRows(orca: OrcaWorkerApi): Promise<{ rows: Map<string, WorkspaceRow>; truncated: boolean }> {
  const { workspaces, truncated } = await orca.host.call('workspace.list', { includeStatus: true })
  return { rows: new Map(workspaces.map((row) => [row.id, row])), truncated: truncated === true }
}

function stateOf(row: WorkspaceRow | undefined, truncated: boolean): AgentState {
  if (!row) return truncated ? 'idle' : 'gone'
  switch (row.status?.state) {
    case 'working':
      return 'working'
    case 'permission':
      return 'needs-you'
    case 'done':
      return 'done'
    default:
      return 'idle'
  }
}

export async function linkViews(orca: OrcaWorkerApi, account: Account): Promise<LinkView[]> {
  const links = await readLinks(orca, account)
  if (links.length === 0) return []
  const { rows, truncated } = await workspaceRows(orca)
  return [...links]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((link) => {
      const row = rows.get(link.workspaceId)
      return {
        taskId: link.taskId,
        taskName: link.taskName,
        url: link.url,
        workspaceId: link.workspaceId,
        workspaceName: row?.name ?? '',
        branch: row?.branch ?? null,
        agent: link.agent,
        state: stateOf(row, truncated),
        lastActivityAt: row?.status?.lastActivityAt ?? null
      }
    })
}
