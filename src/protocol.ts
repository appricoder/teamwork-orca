// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/** How the saved access authenticates: an API key (Basic) or an OAuth token (Bearer). */
export type AuthKind = 'apikey' | 'token'

export type Account = {
  origin: string
  userId: number
  name: string
  authKind: AuthKind
}

/** The account a panel shows; writes carry it, so a panel that has not seen another panel's connect yet cannot write as the new account. */
export type AccountRef = Pick<Account, 'origin' | 'userId'>

export type AccountState = {
  account: Account | null
  /** Set when Teamwork refused the saved access; the panel asks to connect again. */
  needsReconnect: boolean
  /** `unavailable`: no OS key store, the access is kept in memory until Orca quits. */
  protection: 'os-keyring' | 'unavailable'
}

export type QuickFilter = 'all' | 'overdue' | 'today' | 'thisweek'

/** Whose tasks the list shows. */
export type AssigneeFilter = 'me' | 'meAndUnassigned' | 'unassigned' | 'following' | 'everyone'

export type Stage = { id: number; name: string }

export type CommentStats = { total: number; unread: number }

export type TaskQuery = { filter: QuickFilter; assignee: AssigneeFilter; search: string; projectId: number | null; page: number }

export type TaskRow = {
  id: number
  name: string
  url: string
  projectId: number | null
  projectName: string
  tasklistName: string
  dueDate: string | null
  priority: string | null
  /** Stage name when the task is in a workflow stage (not the backlog). */
  stageName: string | null
  /** People the task is assigned to; teams and companies count as assigned but have no ids here. */
  assigneeIds: number[]
  assigneeNames: string[]
  assigned: boolean
  /** Missing when Teamwork did not give the counts; the list works without them. */
  commentStats?: CommentStats
}

export type TaskComment = { id: number; author: string; postedAt: string; text: string; unread: boolean }

export type TaskDetail = TaskRow & {
  description: string
  workflowId: number | null
  stageId: number | null
  /** Stages of the task's workflow, in board order; empty without a workflow. */
  stages: Stage[]
  canComplete: boolean
  /** Newest comments, oldest first. Only `tasks.get` loads them; missing when they could not be loaded. */
  comments?: TaskComment[]
  /** More comments exist than were loaded. */
  moreComments?: boolean
}

export type TaskPage = {
  tasks: TaskRow[]
  hasMore: boolean
  /** Projects of the loaded tasks, for the project filter. */
  projects: { id: number; name: string }[]
}

export type OrcaProjectOption = { id: string; name: string; hostId: string | null }

export type StartOptions = {
  projects: OrcaProjectOption[]
  agents: string[]
  projectId: string | null
  agent: string
  /** Stage preselected for "Move to", guessed from its name; null when the task has no workflow. */
  moveToStageId: number | null
  /** Workspace name from the plugin's pattern; Orca names the branch after it. */
  name: string
}

export type AgentState = 'working' | 'needs-you' | 'done' | 'idle' | 'gone'

export type LinkView = {
  taskId: number
  taskName: string
  url: string
  workspaceId: string
  workspaceName: string
  branch: string | null
  agent: string
  state: AgentState
  lastActivityAt: number | null
}

declare module 'orca' {
  interface PluginRequests {
    'account.get': { output: AccountState }
    'account.connect': { input: { address: string; secret: string }; output: AccountState }
    'account.disconnect': { output: AccountState }
    'tasks.list': {
      input: TaskQuery
      output: TaskPage
    }
    'tasks.get': { input: { id: number }; output: TaskDetail }
    'comments.markRead': { input: { account: AccountRef; ids: number[] }; output: { marked: number[] } }
    'tasks.comment': { input: { account: AccountRef; id: number; body: string }; output: { ok: true } }
    'tasks.complete': { input: { account: AccountRef; id: number }; output: { ok: true } }
    'tasks.move': { input: { account: AccountRef; id: number; workflowId: number; stageId: number }; output: TaskDetail }
    'start.options': { input: { taskId: number }; output: StartOptions }
    'start.run': {
      input: { account: AccountRef; taskId: number; projectId: string; hostId: string | null; agent: string; moveToStageId: number | null; name: string; skipSetup: boolean }
      output: { workspaceId: string; warning: string | null }
    }
    'links.list': { output: LinkView[] }
    'links.open': { input: { taskId: number }; output: { ok: true } }
    'mcp.config': { output: { authKind: AuthKind; config: string | null } }
    /** Starts Teamwork's token tool on this computer, unless it already runs, and returns the address of its page. */
    'token.tool.start': { output: { url: string; alreadyRunning: boolean } }
  }
  interface PluginPanelEvents {
    /** Connected, disconnected or the saved access stopped working. */
    'account.changed': AccountState
    /** A task was started, removed or its agent changed state. */
    'links.changed': { at: number }
  }
}
