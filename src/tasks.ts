// Teamwork v3 task payloads -> what the panel shows. Text from Teamwork is untrusted: it is cut to
// size here and the panel renders it only as text or Orca's sanitized Markdown.
import type { AssigneeFilter, CommentStats, Stage, TaskComment, TaskDetail, TaskPage, TaskQuery, TaskRow } from './protocol.ts'

const PAGE_SIZE = 50
const NAME_MAX = 200
const DESCRIPTION_MAX = 12 * 1024

type ApiTask = {
  id: number
  name: string
  description?: string | null
  descriptionContentType?: string | null
  priority?: string | null
  dueDate?: string | null
  tasklistId?: number
  tasklist?: { id: number; meta?: { name?: string; projectId?: number } }
  workflowStages?: { workflowId: number; stageId: number }[] | null
  userPermissions?: { canComplete?: boolean }
  parentTaskId?: number | null
  assigneeUserIds?: number[] | null
  assigneeTeamIds?: number[] | null
  assigneeCompanyIds?: number[] | null
}

export type ApiStage = { id: number; name: string; displayOrder?: number }

export type ApiTaskList = {
  tasks?: ApiTask[]
  meta?: { page?: { hasMore?: boolean } }
  included?: {
    projects?: Record<string, { id: number; name: string }>
    tasklists?: Record<string, { id: number; name: string; projectId?: number }>
    stages?: Record<string, { id: number; name: string }>
    users?: Record<string, { id: number; firstName?: string; lastName?: string }>
  }
}

/**
 * One query per entry, merged by the worker: Teamwork ANDs its filters, and "mine" means assigned to me
 * or followed by me (Teamwork makes a person a follower when someone mentions them).
 * `responsiblePartyIds=0` means unassigned; with no filter Teamwork lists everyone's tasks.
 */
const WHOSE: Record<AssigneeFilter, (userId: number) => ([string, string] | null)[]> = {
  me: (userId) => [
    ['responsiblePartyIds', String(userId)],
    ['followedByUserIds', String(userId)]
  ],
  meAndUnassigned: (userId) => [
    ['responsiblePartyIds', `${userId},0`],
    ['followedByUserIds', String(userId)]
  ],
  unassigned: () => [['responsiblePartyIds', '0']],
  following: (userId) => [['followedByUserIds', String(userId)]],
  everyone: () => [null]
}

export function listPaths(input: TaskQuery, userId: number): string[] {
  return (WHOSE[input.assignee] ?? WHOSE.me)(userId).map((whose) => listPath(input, whose))
}

function listPath(input: TaskQuery, whose: [string, string] | null): string {
  const query = new URLSearchParams({
    orderBy: 'duedate',
    orderMode: 'asc',
    page: String(Math.max(1, input.page)),
    pageSize: String(PAGE_SIZE),
    include: 'projects,tasklists,workflows.stages,users',
    'fields[projects]': 'id,name',
    'fields[users]': 'id,firstName,lastName',
    'fields[tasklists]': 'id,name,projectId',
    'fields[workflows]': 'id',
    'fields[stages]': 'id,name'
  })
  if (whose) query.set(...whose)
  if (input.filter !== 'all') query.set('taskFilter', input.filter)
  const search = input.search.trim().slice(0, 200)
  if (search) query.set('searchTerm', search)
  const base = input.projectId ? `/projects/api/v3/projects/${input.projectId}/tasks.json` : '/projects/api/v3/tasks.json'
  return `${base}?${query}`
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

function fullName(user?: { firstName?: string; lastName?: string }): string {
  return `${user?.firstName ?? ''} ${user?.lastName ?? ''}`.trim()
}

function projectList(projects: Map<number, string>): TaskPage['projects'] {
  return [...projects].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
}

function rowOf(task: ApiTask, origin: string, included: ApiTaskList['included']): TaskRow {
  const tasklistId = task.tasklist?.id ?? task.tasklistId
  const tasklist = tasklistId ? included?.tasklists?.[tasklistId] : undefined
  const projectId = tasklist?.projectId ?? task.tasklist?.meta?.projectId ?? null
  const project = projectId ? included?.projects?.[projectId] : undefined
  const stageId = task.workflowStages?.[0]?.stageId
  const assigneeIds = task.assigneeUserIds ?? []
  const assigneeNames = assigneeIds
    .map((id) => included?.users?.[id])
    .filter((user) => !!user)
    .map((user) => clip(fullName(user), NAME_MAX))
    .filter(Boolean)
  return {
    id: task.id,
    name: clip(task.name, NAME_MAX),
    url: `${origin}/app/tasks/${task.id}`,
    projectId,
    projectName: clip(project?.name ?? '', NAME_MAX),
    tasklistName: clip(tasklist?.name ?? task.tasklist?.meta?.name ?? '', NAME_MAX),
    dueDate: task.dueDate ?? null,
    priority: task.priority ?? null,
    stageName: stageId ? clip(included?.stages?.[stageId]?.name ?? '', NAME_MAX) || null : null,
    assigneeIds,
    assigneeNames,
    assigned: assigneeIds.length > 0 || (task.assigneeTeamIds?.length ?? 0) > 0 || (task.assigneeCompanyIds?.length ?? 0) > 0
  }
}

/** Teamwork has no list filter for subtasks, so they are dropped here (a page may come out short). */
export function pageOf(list: ApiTaskList, origin: string, includeSubtasks: boolean): TaskPage {
  const tasks = (list.tasks ?? [])
    .filter((task) => includeSubtasks || !task.parentTaskId)
    .map((task) => rowOf(task, origin, list.included))
  const projects = new Map<number, string>()
  for (const task of tasks) if (task.projectId) projects.set(task.projectId, task.projectName)
  return {
    tasks,
    hasMore: list.meta?.page?.hasMore === true,
    projects: projectList(projects)
  }
}

/** By due date with undated tasks last, as Teamwork orders one list. */
export function byDueDate(a: TaskRow, b: TaskRow): number {
  return (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999')
}

/** Union of pages from several queries. */
export function mergePages(pages: TaskPage[]): TaskPage {
  if (pages.length === 1) return pages[0]
  const tasks = new Map<number, TaskRow>()
  for (const page of pages) for (const task of page.tasks) if (!tasks.has(task.id)) tasks.set(task.id, task)
  const projects = new Map(pages.flatMap((page) => page.projects.map((project) => [project.id, project.name] as const)))
  return {
    tasks: [...tasks.values()].sort(byDueDate),
    hasMore: pages.some((page) => page.hasMore),
    projects: projectList(projects)
  }
}

type ApiComment = {
  id: number
  objectId: number
  body?: string
  htmlBody?: string
  contentType?: string
  postedByUserId?: number
  postedDateTime?: string
  meta?: { isRead?: boolean }
}

export type ApiCommentList = {
  comments?: ApiComment[]
  meta?: { page?: { hasMore?: boolean } }
  included?: { users?: Record<string, { firstName?: string; lastName?: string }> }
}

const COMMENTS_SHOWN = 50
const COMMENT_MAX = 4 * 1024
/** UTF-8 bytes of all shown comments: the panel renders at most 512 KiB, and the rest of the detail needs room too. */
const COMMENTS_BYTES_MAX = 256 * 1024

/** Only ids and the read flag, for the counts in the list. */
export function commentStatsPath(taskIds: number[], page: number): string {
  return `/projects/api/v3/comments.json?objectType=task&objectIds=${taskIds.join(',')}&fields[comments]=id,objectId,meta&pageSize=500&page=${page}`
}

export function countComments(lists: ApiCommentList[]): Map<number, CommentStats> {
  const counts = new Map<number, CommentStats>()
  for (const comment of lists.flatMap((list) => list.comments ?? [])) {
    const count = counts.get(comment.objectId) ?? { total: 0, unread: 0 }
    count.total++
    if (comment.meta?.isRead === false) count.unread++
    counts.set(comment.objectId, count)
  }
  return counts
}

export function commentsPath(taskId: number): string {
  return `/projects/api/v3/comments.json?objectType=task&objectIds=${taskId}&include=users&fields[users]=id,firstName,lastName&orderBy=date&orderMode=desc&pageSize=${COMMENTS_SHOWN}`
}

/** Teamwork sends the newest first; the panel shows them as a conversation, oldest first. */
export function commentsOf(list: ApiCommentList): { comments: TaskComment[]; more: boolean } {
  const comments: TaskComment[] = []
  const encoder = new TextEncoder()
  let bytes = 0
  for (const comment of list.comments ?? []) {
    const user = comment.postedByUserId ? list.included?.users?.[comment.postedByUserId] : undefined
    const html = comment.contentType?.toUpperCase() !== 'TEXT' && comment.htmlBody
    const shown = {
      id: comment.id,
      author: clip(fullName(user) || 'Someone', NAME_MAX),
      postedAt: comment.postedDateTime ?? '',
      text: clip(html ? descriptionText(html, 'HTML') : (comment.body ?? '').trim(), COMMENT_MAX),
      unread: comment.meta?.isRead === false
    }
    bytes += encoder.encode(shown.text).length + encoder.encode(shown.author).length
    // The newest come first, so the older ones are left out, as beyond the page.
    if (bytes > COMMENTS_BYTES_MAX) return { comments: comments.reverse(), more: true }
    comments.push(shown)
  }
  return { comments: comments.reverse(), more: list.meta?.page?.hasMore === true }
}

export function detailOf(
  payload: { task: ApiTask; included?: ApiTaskList['included'] },
  origin: string,
  stages: Stage[]
): TaskDetail {
  const task = payload.task
  const workflow = task.workflowStages?.[0]
  const row = rowOf(task, origin, payload.included)
  const stageId = workflow?.stageId || null
  return {
    ...row,
    stageName: stageId ? (stages.find((stage) => stage.id === stageId)?.name ?? row.stageName) : null,
    description: clip(descriptionText(task.description ?? '', task.descriptionContentType ?? ''), DESCRIPTION_MAX),
    workflowId: workflow?.workflowId ?? null,
    stageId,
    stages,
    canComplete: task.userPermissions?.canComplete !== false
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** HTML (or text that may hold tags) -> readable plain text with list dashes and paragraphs. */
export function descriptionText(source: string, contentType: string): string {
  const type = contentType.toUpperCase()
  // Plain text keeps its < and >, as in code such as Map<string, User>.
  if (type === 'MARKDOWN' || type === 'TEXT') return source.trim()
  return source
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n- ')
    .replace(/<\s*\/\s*(p|div|h[1-6]|ul|ol|tr|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
      }
      return ENTITIES[name.toLowerCase()] ?? entity
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** The stage that means "work started", by name: In progress, Doing, Started, WIP. */
export function guessInProgressStage(stages: Stage[]): number | null {
  const named = (pattern: RegExp) => stages.find((stage) => pattern.test(stage.name.trim()) && !/\b(not|no|un)\b|\bun-?started\b/i.test(stage.name))
  // A whole name first, so "In progress" wins over "Started on design"; "Not started" never counts.
  const match = named(/^(in[\s-]?progress|doing|started|wip|working)$/i) ?? named(/\b(in[\s-]?progress|doing|wip)\b/i)
  return match?.id ?? null
}

function stripAccents(text: string): string {
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
}

export function slug(name: string): string {
  return stripAccents(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
}

const DEFAULT_WORKSPACE_NAME = 'tw-{id}-{slug}'

/** Keeps what Git accepts in a branch name. Slashes stay, for patterns such as `feature/{id}`. */
export function branchSafe(name: string): string {
  return stripAccents(name)
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/-{2,}/g, '-')
    .replace(/^[-./]+|[-./]+$/g, '')
    .slice(0, 200)
}

/** Fills `{id}` and `{slug}` from the task. Orca then adds its own branch prefix, if one is set in Orca. */
export function workspaceName(pattern: string, task: { id: number; name: string }): string {
  const filled = (pattern.trim() || DEFAULT_WORKSPACE_NAME).replaceAll('{id}', String(task.id)).replaceAll('{slug}', slug(task.name))
  return branchSafe(filled) || `tw-${task.id}`
}
