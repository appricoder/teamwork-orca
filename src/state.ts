// Panel state and the actions that change it. Everything Teamwork or Orca does goes through the
// worker (`plugin.request`); the panel keeps only what it shows.
import { atom, plugin, read, set, update } from 'orca'
import type { Account, AccountRef, AccountState, AssigneeFilter, LinkView, QuickFilter, StartOptions, TaskDetail, TaskPage, TaskQuery } from './protocol.ts'
import { byDueDate } from './tasks.ts'

export type View = 'tasks' | 'progress'

export const accountAtom = atom<AccountState | null>(null)
export const view = atom<View>('view', 'tasks', { persist: 'plugin' })
export const notice = atom<{ tone: 'success' | 'warning' | 'danger'; text: string } | null>(null)

export const filter = atom<QuickFilter>('filter', 'all', { persist: 'plugin' })
export const assignee = atom<AssigneeFilter>('assignee', 'me', { persist: 'plugin' })
export const search = atom('')
export const projectFilter = atom<number | null>(null)
const EMPTY_PAGE = { tasks: [], hasMore: false, projects: [], page: 1 }
export const page = atom<TaskPage & { page: number }>(EMPTY_PAGE)
export const loading = atom(false)
export const listError = atom<string | null>(null)

export const selectedId = atom<number | null>(null)
export const detail = atom<TaskDetail | null>(null)
export const detailError = atom<string | null>(null)
export const commentDraft = atom('')
export const busy = atom<string | null>(null)

export const startForm = atom<(StartOptions & { skipSetup?: boolean }) | null>(null)
export const links = atom<LinkView[]>([])

export const mcpConfig = atom<string | null>(null)

export function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Something went wrong.'
}

let listRequest = 0
let linksRequest = 0
/** Changes with the account, so an answer for the previous one never lands on the same task id. */
let accountEpoch = 0
/** Bumped on every open and close of the detail, so an answer for an earlier opening of the same task is dropped. */
let detailOpen = 0
/** Comments already marked read, so opening a task twice before the answer does not count them twice. */
const markedComments = new Set<number>()
/** Comments Teamwork refused to mark: tried again on the next open, not on every render of the detail. */
const failedComments = new Set<number>()
/** Bumped when Teamwork confirms comments as read: a list asked for before that may still count them. */
let commentsMarked = 0

/** The query of the list shown: "Load more" continues it, even when the search box holds text not yet applied. */
let shownQuery: Omit<TaskQuery, 'page'> | null = null

export async function loadTasks(more = false): Promise<void> {
  const ticket = ++listRequest
  const nextPage = more ? read(page).page + 1 : 1
  set(loading, true)
  if (!more) set(listError, null)
  const marks = commentsMarked
  const query =
    more && shownQuery ? shownQuery : { filter: read(filter), assignee: read(assignee), search: read(search), projectId: read(projectFilter) }
  try {
    const answer = await plugin.request('tasks.list', { ...query, page: nextPage })
    if (ticket !== listRequest) return
    shownQuery = query
    update(page, (previous) => ({
      ...answer,
      page: nextPage,
      // Sorted again: with My tasks the next page of one query can hold tasks due before ones already shown.
      tasks: more ? [...previous.tasks, ...answer.tasks.filter((task) => !previous.tasks.some((old) => old.id === task.id))].sort(byDueDate) : answer.tasks,
      // Keep the projects seen so far, so the filter does not lose the one that is selected.
      projects: mergeProjects(more || read(projectFilter) ? previous.projects : [], answer.projects)
    }))
    // Rows already shown keep their counts on "Load more", so only a fresh list can bring back read comments.
    if (!more && marks !== commentsMarked) void loadTasks()
  } catch (error) {
    if (ticket === listRequest) set(listError, message(error))
  } finally {
    if (ticket === listRequest) set(loading, false)
  }
}

function mergeProjects(a: TaskPage['projects'], b: TaskPage['projects']): TaskPage['projects'] {
  const all = new Map([...a, ...b].map((project) => [project.id, project.name]))
  return [...all].map(([id, name]) => ({ id, name })).sort((x, y) => x.name.localeCompare(y.name))
}

export async function loadLinks(): Promise<void> {
  const ticket = ++linksRequest
  try {
    const answer = await plugin.request('links.list')
    if (ticket === linksRequest) set(links, answer)
  } catch {
    // The In progress tab keeps what it showed.
  }
}

export async function openTask(id: number): Promise<void> {
  set(selectedId, id)
  set(detail, null)
  set(detailError, null)
  set(startForm, null)
  set(commentDraft, '')
  detailOpen++
  for (const comment of failedComments) markedComments.delete(comment)
  failedComments.clear()
  const open = watchOpen(id)
  try {
    const task = await plugin.request('tasks.get', { id })
    if (open()) set(detail, task)
  } catch (error) {
    if (open()) set(detailError, message(error))
  }
}

/**
 * Comments the person sees count as read, as in Teamwork itself; older unread ones beyond the shown
 * ones stay counted. The panel calls it only while the detail is on screen.
 */
export function markShownComments(task: TaskDetail): void {
  if (read(detail) !== task || !read(accountAtom)?.account) return
  const unread = task.comments?.filter((comment) => comment.unread && !markedComments.has(comment.id)).map((comment) => comment.id) ?? []
  if (unread.length === 0) return
  for (const id of unread) markedComments.add(id)
  const epoch = accountEpoch
  // A list loaded after this point may already count these as read; only the list shown now may lose them.
  const listShown = listRequest
  void plugin
    .request('comments.markRead', { account: shownAccount(), ids: unread })
    .then(({ marked }) => {
      if (epoch !== accountEpoch) return
      for (const id of unread) if (!marked.includes(id)) failedComments.add(id)
      if (marked.length === 0) return
      commentsMarked++
      // A list asked for since may have been counted before Teamwork took the mark: ask again.
      if (listShown !== listRequest) return void loadTasks()
      update(page, (previous) => ({
        ...previous,
        tasks: previous.tasks.map((row) =>
          row.id === task.id && row.commentStats
            ? { ...row, commentStats: { ...row.commentStats, unread: Math.max(0, row.commentStats.unread - marked.length) } }
            : row
        )
      }))
    })
    .catch(() => {
      if (epoch === accountEpoch) for (const id of unread) failedComments.add(id)
    })
}

export function closeTask(): void {
  detailOpen++
  set(selectedId, null)
  set(detail, null)
  set(startForm, null)
}

/** Tells later whether the account is still the same one. */
export function watchAccount(): () => boolean {
  const epoch = accountEpoch
  return () => epoch === accountEpoch
}

/** Tells later whether the task is still the one open, under the same account, so a late answer lands nowhere else. */
export function watchOpen(id: number): () => boolean {
  const epoch = accountEpoch
  const opening = detailOpen
  return () => read(selectedId) === id && epoch === accountEpoch && opening === detailOpen
}

/** The account this panel shows, for writes; the worker refuses them when another one was connected meanwhile. */
export function shownAccount(): AccountRef {
  const account = read(accountAtom)?.account
  if (!account) throw new Error('Connect to Teamwork first.')
  return { origin: account.origin, userId: account.userId }
}

export function sameAccount(a: Account | null | undefined, b: Account | null | undefined): boolean {
  return a?.origin === b?.origin && a?.userId === b?.userId
}

/** Ids, projects and links belong to one Teamwork site: none of them may reach another account. */
export function forgetAccountView(): void {
  closeTask()
  set(projectFilter, null)
  set(search, '')
  set(page, EMPTY_PAGE)
  shownQuery = null
  set(links, [])
  set(mcpConfig, null)
  // Answers still on their way belong to the previous account.
  accountEpoch++
  markedComments.clear()
  failedComments.clear()
  listRequest++
  linksRequest++
  set(loading, false)
}

/**
 * Runs one action at a time with a label for its button, and shows the outcome: plain text is a success,
 * an object gives its own tone, such as a warning for a partial result.
 */
export async function act(label: string, fn: () => Promise<string | { tone: 'success' | 'warning'; text: string } | null>): Promise<void> {
  if (read(busy)) return
  set(busy, label)
  set(notice, null)
  try {
    const done = await fn()
    if (done) set(notice, typeof done === 'string' ? { tone: 'success', text: done } : done)
  } catch (error) {
    set(notice, { tone: 'danger', text: message(error) })
  } finally {
    set(busy, null)
  }
}
