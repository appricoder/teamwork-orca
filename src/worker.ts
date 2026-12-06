// The plugin's worker: every Teamwork call and every Orca action goes through here, the panel only
// asks. Orca transpiles this file when it loads, with no build step.
import type { OrcaWorkerApi } from 'orca/worker'
import { accountState, connect, currentAccess, disconnect, markNeedsReconnect, NotConnectedError, savedAccount, scopeKey } from './account.ts'
import { type Link, linkViews, readLinks, serialized, updateLinks, workspaceRows } from './links.ts'
import { mcpServerName, taskPrompt } from './prompt.ts'
import type { Account, AccountRef, CommentStats, OrcaProjectOption, Stage, TaskDetail } from './protocol.ts'
import { type ApiCommentList, type ApiStage, type ApiTaskList, branchSafe, commentsOf, commentsPath, commentStatsPath, countComments, detailOf, guessInProgressStage, listPaths, mergePages, pageOf, slug, workspaceName } from './tasks.ts'
import { type Access, call, TeamworkError } from './teamwork.ts'
import { startTokenTool, stopTokenTool } from './token-tool.ts'

const AGENTS = ['claude', 'codex', 'gemini', 'opencode', 'cursor', 'copilot', 'amp', 'droid', 'goose', 'aider', 'qwen-code', 'kimi', 'pi']
const COMMENT_POST_MAX = 10_000
const NOTIFY_EVERY_MS = 60_000
/** At 500 comments a page. A page of tasks with more comments than that gets no counts rather than low ones. */
const COMMENT_PAGES = 6
/** Counts are extra: they get what is left of this, so the list answers within Orca's 30 s request limit. */
const LIST_BUDGET_MS = 27_000
const COMMENT_BUDGET_MS = 8_000

type Settings = {
  defaultAgent: string
  moveOnStart: boolean
  commentOnStart: boolean
  notifyWhenWaiting: boolean
  includeSubtasks: boolean
  workspaceName: string
}

async function settings(orca: OrcaWorkerApi): Promise<Settings> {
  const all = await orca.settings.get()
  return {
    defaultAgent: typeof all.defaultAgent === 'string' ? all.defaultAgent.trim() : '',
    moveOnStart: all.moveOnStart !== false,
    commentOnStart: all.commentOnStart === true,
    notifyWhenWaiting: all.notifyWhenWaiting !== false,
    includeSubtasks: all.includeSubtasks === true,
    workspaceName: typeof all.workspaceName === 'string' ? all.workspaceName : ''
  }
}

/** The project of the workspace the person is in, if any. Workspace rows may name it as `repo:<id>`. */
async function currentProjectId(orca: OrcaWorkerApi): Promise<string | null> {
  try {
    const context = await orca.host.call('workspace.readContext')
    if (!context?.workspaceId) return null
    const row = (await orca.host.call('workspace.list')).workspaces.find((workspace) => workspace.id === context.workspaceId)
    return row?.projectId?.replace(/^repo:/, '') ?? null
  } catch {
    return null
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const starting = new Set<number>()
  /** Links whose save failed, by account scope and task: a second Start opens that workspace instead of making another. */
  const unsavedLinks = new Map<string, Link>()
  const lastNotified = new Map<string, number>()

  const postLinks = () => orca.panels.post('links.changed', { at: Date.now() })
  const projectMap = async (account: Account) => ((await orca.storage.get(scopeKey(account, 'projectMap'))) as Record<string, string> | null) ?? {}

  /** Runs `fn` with the saved access; a 401 marks the account for reconnecting and tells the panels. */
  async function teamwork<T>(fn: (ctx: { account: Account; access: Access }) => Promise<T>, shown?: AccountRef): Promise<T> {
    let used: { account: Account; access: Access } | null = null
    try {
      used = await currentAccess(orca)
      if (shown && (shown.origin !== used.account.origin || shown.userId !== used.account.userId)) {
        throw new Error('Another Teamwork account was connected meanwhile. Open the task again.')
      }
      return await fn(used)
    } catch (error) {
      if (error instanceof TeamworkError && error.kind === 'unauthorized' && (await markNeedsReconnect(orca, () => stillCurrent(used)))) {
        orca.panels.post('account.changed', await accountState(orca))
      }
      if (error instanceof TeamworkError || error instanceof NotConnectedError) throw new Error(error.message)
      throw error
    }
  }

  /** A 401 for access replaced meanwhile (a new connect) says nothing about the new one. */
  async function stillCurrent(used: { account: Account; access: Access } | null): Promise<boolean> {
    try {
      const now = await currentAccess(orca)
      // Without `used` the access could not be read; it reads fine now, so a connect replaced it meanwhile.
      if (!used) return false
      return now.account.origin === used.account.origin && now.account.userId === used.account.userId && now.access.secret === used.access.secret
    } catch {
      return true
    }
  }

  async function stagesOf(access: Access, workflowId: number | null, signal?: AbortSignal): Promise<Stage[]> {
    if (!workflowId) return []
    const { stages } = await call<{ stages?: ApiStage[] }>(access, `/projects/api/v3/workflows/${workflowId}/stages.json`, { signal })
    return (stages ?? [])
      .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
      .map((stage) => ({ id: stage.id, name: stage.name }))
  }

  async function taskDetail(access: Access, id: number, signal?: AbortSignal): Promise<TaskDetail> {
    const payload = await call<Parameters<typeof detailOf>[0]>(
      access,
      `/projects/api/v3/tasks/${id}.json?include=projects,tasklists&fields[projects]=id,name&fields[tasklists]=id,name,projectId`,
      { signal }
    )
    const workflowId = payload.task.workflowStages?.[0]?.workflowId ?? null
    return detailOf(payload, access.origin, await stagesOf(access, workflowId, signal))
  }

  /** Teamwork answers 204 to a stage move it ignores, so the task is read again to confirm. */
  async function moveTask(access: Access, id: number, workflowId: number, stageId: number, signal?: AbortSignal): Promise<TaskDetail> {
    await call(access, `/projects/api/v3/tasks/${id}/workflows/${workflowId}.json`, { method: 'PATCH', body: { stageId, positionAfterTask: -1 }, signal })
    const task = await taskDetail(access, id, signal)
    if (task.stageId !== stageId) throw new Error('Teamwork did not move the task. Check the workflow in Teamwork.')
    return task
  }

  async function comment(access: Access, id: number, body: string, signal?: AbortSignal): Promise<void> {
    await call(access, `/tasks/${id}/comments.json`, { method: 'POST', body: { comment: { body, contentType: 'TEXT' } }, signal })
  }

  /**
   * False only when the workspace is gone for sure, or may be gone and `projectId` is another project the person
   * chose; Start then creates a new one and replaces the link. A partial workspace list cannot tell, so opening decides.
   */
  async function openExisting(link: Link, projectId: string): Promise<boolean> {
    const { rows, truncated } = await workspaceRows(orca)
    const listed = rows.has(link.workspaceId)
    if (!listed && !truncated) {
      await refuseIfHostUnreachable(link, projectId)
      return false
    }
    try {
      await orca.host.call('workspace.open', { workspaceId: link.workspaceId })
      return true
    } catch (error) {
      // Only a plain refusal says the workspace is gone; a host down, a timeout or a limit says nothing about it.
      const { code, retryable } = error as { code?: string; retryable?: boolean }
      if (listed || retryable || (code !== 'action_failed' && code !== 'invalid_params')) throw error
      await refuseIfHostUnreachable(link, projectId)
      return false
    }
  }

  /** Orca lists nothing from an SSH host it cannot reach, so a missing workspace there is not a removed one. */
  async function refuseIfHostUnreachable(link: Link, projectId: string): Promise<void> {
    if (!link.hostId || link.hostId === 'local' || projectId !== link.projectId) return
    const { projects, truncated } = await orca.host.call('project.list')
    if (!truncated && !projects.some((project) => project.id === link.projectId)) {
      throw new Error("This task's workspace is on a host Orca cannot reach now. Connect to it in Orca, or pick another project, and press Start again.")
    }
  }

  async function workspaceNamedIn(error: unknown): Promise<string | null> {
    const text = error instanceof Error ? error.message : ''
    if (!text) return null
    try {
      const { rows } = await workspaceRows(orca)
      return [...rows.keys()].find((id) => text.includes(id)) ?? null
    } catch {
      return null
    }
  }

  orca.panels.handle('account.get', () => accountState(orca))

  orca.panels.handle('account.connect', async ({ address, secret }) => {
    try {
      const state = await connect(orca, address, secret)
      stopTokenTool()
      orca.panels.post('account.changed', state)
      postLinks()
      return state
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : 'Could not connect.')
    }
  })

  orca.panels.handle('account.disconnect', async () => {
    const state = await disconnect(orca)
    orca.panels.post('account.changed', state)
    postLinks()
    return state
  })

  orca.panels.handle('tasks.list', (input, { signal }) =>
    teamwork(async ({ account, access }) => {
      const started = Date.now()
      const [{ includeSubtasks }, lists] = await Promise.all([
        settings(orca),
        Promise.all(listPaths(input, account.userId).map((path) => call<ApiTaskList>(access, path, { signal })))
      ])
      const page = mergePages(lists.map((list) => pageOf(list, account.origin, includeSubtasks)))
      const left = Math.min(COMMENT_BUDGET_MS, LIST_BUDGET_MS - (Date.now() - started))
      const counts = left < 1_000 ? null : await commentCounts(access, page.tasks.map((task) => task.id), signal, left)
      return counts ? { ...page, tasks: page.tasks.map((task) => ({ ...task, commentStats: counts.get(task.id) ?? { total: 0, unread: 0 } })) } : page
    })
  )

  /** Counts are extra: without them the list still shows, so a failure gives none. */
  async function commentCounts(access: Access, taskIds: number[], signal: AbortSignal, budgetMs: number): Promise<Map<number, CommentStats> | null> {
    if (taskIds.length === 0) return new Map()
    const budget = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)])
    try {
      const lists: ApiCommentList[] = []
      for (let page = 1; page <= COMMENT_PAGES; page++) {
        const list = await call<ApiCommentList>(access, commentStatsPath(taskIds, page), { signal: budget })
        lists.push(list)
        if (!list.meta?.page?.hasMore) return countComments(lists)
      }
      return null
    } catch {
      return null
    }
  }

  orca.panels.handle('tasks.get', ({ id }, { signal }) =>
    teamwork(async ({ access }) => {
      const [task, comments] = await Promise.all([
        taskDetail(access, id, signal),
        call<ApiCommentList>(access, commentsPath(id), { signal }).then(commentsOf, () => null)
      ])
      return comments ? { ...task, comments: comments.comments, moreComments: comments.more } : task
    })
  )

  // The panel asks once it shows the comments, so a detail nobody saw marks nothing.
  orca.panels.handle('comments.markRead', ({ account, ids }, { signal }) =>
    teamwork(async ({ access }) => {
      const asked = ids.slice(0, 50)
      const results = await Promise.allSettled(asked.map((id) => call(access, `/comments/${id}/markread.json`, { method: 'PUT', signal })))
      return { marked: asked.filter((_, index) => results[index].status === 'fulfilled') }
    }, account)
  )

  orca.panels.handle('tasks.comment', ({ account, id, body }, { signal }) =>
    teamwork(async ({ access }) => {
      const text = body.trim()
      if (!text) throw new Error('Write a comment first.')
      if (text.length > COMMENT_POST_MAX) throw new Error(`The comment is too long. Keep it under ${COMMENT_POST_MAX} characters.`)
      await comment(access, id, text, signal)
      return { ok: true as const }
    }, account)
  )

  orca.panels.handle('tasks.complete', ({ account, id }, { signal }) =>
    teamwork(async ({ access }) => {
      await call(access, `/tasks/${id}/complete.json`, { method: 'PUT', signal })
      postLinks()
      return { ok: true as const }
    }, account)
  )

  orca.panels.handle('tasks.move', ({ account, id, workflowId, stageId }, { signal }) =>
    teamwork(({ access }) => moveTask(access, id, workflowId, stageId, signal), account)
  )

  orca.panels.handle('start.options', ({ taskId }, { signal }) =>
    teamwork(async ({ account, access }) => {
      const [task, { projects }, config, current, lastAgent] = await Promise.all([
        taskDetail(access, taskId, signal),
        orca.host.call('project.list'),
        settings(orca),
        currentProjectId(orca),
        orca.storage.get('lastAgent') as Promise<string | null>
      ])
      const options: OrcaProjectOption[] = projects
        .filter((project) => project.kind === 'git' && !project.hidden)
        .map((project) => ({ id: project.id, name: project.name, hostId: project.hostId }))
        .sort((a, b) => a.name.localeCompare(b.name))
      const remembered = task.projectId ? (await projectMap(account))[task.projectId] : undefined
      const byName = options.find((project) => slug(project.name) === slug(task.projectName))
      const projectId = [current, remembered].find((id) => options.some((project) => project.id === id)) ?? byName?.id ?? null
      const agent = lastAgent || config.defaultAgent || 'claude'
      const agents = [...new Set([agent, config.defaultAgent, ...AGENTS].filter(Boolean))]
      return {
        projects: options,
        agents,
        projectId,
        agent,
        moveToStageId: config.moveOnStart ? guessInProgressStage(task.stages) : null,
        name: workspaceName(config.workspaceName, task)
      }
    })
  )

  orca.panels.handle('start.run', async (input, { signal }) => {
    if (starting.has(input.taskId)) throw new Error('This task is already starting.')
    starting.add(input.taskId)
    try {
      return await teamwork(async ({ account, access }) => {
        const unsavedKey = `${scopeKey(account, 'links')}:${input.taskId}`
        // The unsaved link is newer than any saved one for the task, which may name a removed workspace.
        const existing = unsavedLinks.get(unsavedKey) ?? (await readLinks(orca, account)).find((link) => link.taskId === input.taskId)
        if (existing && (await openExisting(existing, input.projectId))) {
          if (unsavedLinks.get(unsavedKey) === existing) {
            await updateLinks(orca, account, (links) => [existing, ...links.filter((other) => other.taskId !== existing.taskId)])
              .then(() => (unsavedLinks.delete(unsavedKey), postLinks()))
              .catch(() => undefined)
          }
          return { workspaceId: existing.workspaceId, warning: 'This task already has a workspace, so Orca opened it.' }
        }

        const [task, config] = await Promise.all([taskDetail(access, input.taskId, signal), settings(orca)])
        const name = branchSafe(input.name) || workspaceName(config.workspaceName, task)
        const warnings: string[] = []
        let workspaceId: string
        try {
          const created = await orca.host.call('workspace.create', {
            projectId: input.projectId,
            ...(input.hostId ? { hostId: input.hostId } : {}),
            name,
            agent: input.agent,
            prompt: taskPrompt(task, name),
            ...(input.skipSetup ? { setup: 'skip' as const } : {})
          })
          workspaceId = created.workspaceId
        } catch (error) {
          // When only the agent failed, the workspace exists and its id is in the error: link it, so
          // Start opens it next time instead of creating another one.
          const id = await workspaceNamedIn(error)
          if (!id) {
            // A project set to ask before its setup runs cannot ask a plugin, so Orca refuses the create.
            const refused = (error as { code?: string }).code === 'action_failed' && !input.skipSetup
            if (refused) throw new Error(`${error instanceof Error ? error.message : 'Orca could not create the workspace.'} If the project asks before running its setup, tick "Skip the project's setup" and press Start again.`)
            throw error
          }
          workspaceId = id
          warnings.push(`The workspace was created, but the agent did not start: ${error instanceof Error ? error.message : 'unknown error'}`)
        }

        const link: Link = {
          taskId: task.id,
          taskName: task.name,
          url: task.url,
          workspaceId,
          projectId: input.projectId,
          hostId: input.hostId,
          agent: input.agent,
          createdAt: Date.now()
        }
        // The workspace exists now: a failed save must not hide it, or the next Start makes another one.
        try {
          await updateLinks(orca, account, (links) => [link, ...links.filter((other) => other.taskId !== task.id)])
          unsavedLinks.delete(unsavedKey)
        } catch (error) {
          unsavedLinks.set(unsavedKey, link)
          warnings.push(`The plugin could not save the link to the workspace: ${error instanceof Error ? error.message : 'unknown error'}`)
        }
        // Only the defaults of the next Start form: not worth a warning.
        try {
          if (task.projectId) {
            const teamworkProject = task.projectId
            await serialized(async () => orca.storage.set(scopeKey(account, 'projectMap'), { ...(await projectMap(account)), [teamworkProject]: input.projectId }))
          }
          await orca.storage.set('lastAgent', input.agent)
        } catch {}
        postLinks()

        // The workspace exists now; Teamwork updates after it are best effort.
        if (input.moveToStageId && task.workflowId && task.stageId !== input.moveToStageId) {
          try {
            await moveTask(access, task.id, task.workflowId, input.moveToStageId)
          } catch (error) {
            warnings.push(`The task was not moved: ${error instanceof Error ? error.message : 'unknown error'}`)
          }
        }
        if (config.commentOnStart) {
          try {
            await comment(access, task.id, `Started work in Orca (workspace ${name}, agent ${input.agent}).`)
          } catch (error) {
            warnings.push(`The comment was not posted: ${error instanceof Error ? error.message : 'unknown error'}`)
          }
        }
        return { workspaceId, warning: warnings.join(' ') || null }
      }, input.account)
    } finally {
      starting.delete(input.taskId)
    }
  })

  orca.panels.handle('links.list', async () => {
    const account = await savedAccount(orca)
    return account ? linkViews(orca, account) : []
  })

  orca.panels.handle('links.open', async ({ taskId }) => {
    const account = await savedAccount(orca)
    const link = account && (await readLinks(orca, account)).find((other) => other.taskId === taskId)
    if (!link) throw new Error('This task has no workspace.')
    await orca.host.call('workspace.open', { workspaceId: link.workspaceId })
    return { ok: true as const }
  })

  orca.panels.handle('token.tool.start', startTokenTool)

  orca.panels.handle('mcp.config', () =>
    teamwork(async ({ access }) => ({
      authKind: access.authKind,
      config:
        access.authKind === 'token'
          ? JSON.stringify(
              // One line: Orca's Custom server field is a single-line input.
              { mcpServers: { [mcpServerName(access.origin)]: { url: 'https://mcp.ai.teamwork.com', headers: { Authorization: `Bearer ${access.secret}` } } } }
            )
          : null
    }))
  )

  orca.events.on('agent.status.changed', async (event) => {
    const workspaceId = event.workspaceListId ?? event.workspaceId
    if (!workspaceId) return
    const account = await savedAccount(orca)
    if (!account) return
    const link = (await readLinks(orca, account)).find((other) => other.workspaceId === workspaceId)
    if (!link) return
    postLinks()
    if (event.state !== 'blocked' && event.state !== 'waiting') return
    if (!(await settings(orca)).notifyWhenWaiting) return
    const now = Date.now()
    if (now - (lastNotified.get(workspaceId) ?? 0) < NOTIFY_EVERY_MS) return
    lastNotified.set(workspaceId, now)
    await orca.host.call('notifications.show', { title: 'An agent needs you', body: `Teamwork task: ${link.taskName}` })
  })

  orca.events.on('workspace.removed', async (event) => {
    const workspaceId = event.workspaceListId ?? event.workspaceId
    const account = await savedAccount(orca)
    if (account && (await readLinks(orca, account)).some((link) => link.workspaceId === workspaceId)) postLinks()
  })
}

export function deactivate(): void {
  stopTokenTool()
}
