// Teamwork for Orca: the sidebar panel. No build step: Orca compiles the JSX when it loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Checkbox,
  Code,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { mcpServerName } from './prompt.ts'
import type { AccountState, AssigneeFilter, LinkView, QuickFilter, TaskDetail, TaskRow } from './protocol.ts'
import {
  accountAtom,
  act,
  assignee,
  busy,
  closeTask,
  forgetAccountView,
  watchAccount,
  shownAccount,
  watchOpen,
  sameAccount,
  markShownComments,
  commentDraft,
  detail,
  detailError,
  filter,
  links,
  listError,
  loadLinks,
  loadTasks,
  loading,
  mcpConfig,
  message,
  notice,
  openTask,
  page,
  projectFilter,
  search,
  selectedId,
  startForm,
  view,
  type View
} from './state.ts'

const address = atom('address', '', { persist: 'plugin' })
/** Orca does not tell plugins which MCP servers it has, so the person marks the setup done or postponed, per Teamwork site. */
const mcpSetup = atom<Record<string, 'added' | 'later'>>('mcpSetup', {}, { persist: 'plugin' })
const setupOpen = atom(false)
const stepsOpen = atom(false)
const secret = atom('')
const connectError = atom<string | null>(null)
const connecting = atom(false)
const accountError = atom<string | null>(null)

const API_KEY_HELP = 'In Teamwork: your avatar, Edit my details, API & Mobile.'
const TOKEN_TOOL_PAGE = 'https://www.npmjs.com/package/@teamwork/get-bearer-token'
const TOKEN_STEPS = 'Sign in to Teamwork in the browser, press Create New App (any name, for example Orca), then generate the token. It starts with tkn.'
const tokenTool = atom<{ state: 'idle' | 'starting' | 'running'; url?: string; alreadyRunning?: boolean; error?: string }>({ state: 'idle' })

let panelVisible: PanelContext['visible'] | null = null
let wasVisible: boolean | null = null

/** Orca keeps a hidden panel loaded, so coming back to it would show the list as it was then. */
function refreshWhenShownAgain(): void {
  if (!panelVisible) return
  const visible = read(panelVisible)
  const shownAgain = visible && wasVisible === false
  wasVisible = visible
  if (shownAgain && read(accountAtom)?.account) queueMicrotask(() => void refreshAll())
}

export function setup(ctx: PanelContext): void {
  panelVisible = ctx.visible
  wasVisible = null
  ctx.subscriptions.push(
    plugin.on('account.changed', (state) => {
      const previous = read(accountAtom)
      showAccount(state)
      const otherAccount = !sameAccount(previous?.account, state.account)
      if (otherAccount) forgetAccountView()
      // Also after another panel reconnected the same account: this one showed only the reconnect form.
      if (state.account && !state.needsReconnect && (otherAccount || previous?.needsReconnect)) void refreshAll()
    }),
    plugin.on('links.changed', () => void loadLinks())
  )
  void loadAccount()
}

/** Bumped by every account change this panel shows, so a slower `account.get` cannot undo a newer one. */
let accountShown = 0

function showAccount(state: AccountState): void {
  accountShown++
  set(accountAtom, state)
}

async function loadAccount(): Promise<void> {
  set(accountError, null)
  const asked = accountShown
  try {
    const state = await plugin.request('account.get')
    if (asked !== accountShown) return
    set(accountAtom, state)
    if (state.account) void refreshAll()
  } catch (error) {
    if (asked === accountShown) set(accountError, message(error))
  }
}

function refreshAll(): Promise<unknown> {
  return Promise.all([loadTasks(), loadLinks()])
}

async function submitConnect(): Promise<void> {
  if (read(connecting)) return
  set(connecting, true)
  set(connectError, null)
  try {
    const state = await plugin.request('account.connect', { address: read(address), secret: read(secret) })
    set(secret, '')
    if (!sameAccount(read(accountAtom)?.account, state.account)) forgetAccountView()
    showAccount(state)
    set(tokenTool, { state: 'idle' })
    set(mcpConfig, null)
    void refreshAll()
  } catch (error) {
    set(connectError, message(error))
  } finally {
    set(connecting, false)
  }
}

async function startTokenTool(): Promise<void> {
  if (read(tokenTool).state === 'starting') return
  set(tokenTool, { state: 'starting' })
  try {
    // The first start downloads the tool; the worker gives it 110 s, Orca allows 120 s at most.
    const { url, alreadyRunning } = await plugin.request('token.tool.start', undefined, { timeoutMs: 120_000 })
    set(tokenTool, { state: 'running', url, alreadyRunning })
  } catch (error) {
    set(tokenTool, { state: 'idle', error: message(error) })
  }
}

function TokenTool() {
  const tool = read(tokenTool)
  const url = tool.url
  return (
    <Stack gap="xs">
      <Row>
        <Button variant="outline" icon="play" onPress={() => void startTokenTool()} disabled={tool.state === 'starting'}>
          {tool.state === 'starting' ? 'Starting the token tool...' : 'Get a token'}
        </Button>
      </Row>
      {tool.state === 'starting' ? <Text muted size="sm">The first start downloads the tool and takes a moment.</Text> : null}
      {tool.state === 'running' && url ? (
        <Text muted size="sm">
          {tool.alreadyRunning ? 'Something already runs at 127.0.0.1:8123, most likely the token tool you started in a terminal. Sign in there only if you started it.' : 'The token tool opened in your browser.'} {TOKEN_STEPS} Then paste it
          here. <Link onPress={() => void shell.openExternal(url)}>Open the token tool</Link>
        </Text>
      ) : null}
      {tool.error ? <Text tone="danger">{tool.error}</Text> : null}
      <Text muted size="xs">
        Runs <Code>npx @teamwork/get-bearer-token@1.6.1</Code> on this computer and stops it when you connect.{' '}
        <Link onPress={() => void shell.openExternal(TOKEN_TOOL_PAGE)}>About the tool</Link>
      </Text>
    </Stack>
  )
}

function ConnectView() {
  const state = read(accountAtom)
  const error = read(connectError)
  return (
    <Stack gap="md">
      <Heading level={2}>Connect to Teamwork</Heading>
      {state?.needsReconnect ? (
        <Callout tone="warning" title="Connect again">
          Teamwork no longer accepts the saved access. Paste a new API key or token.
        </Callout>
      ) : null}
      {state?.protection === 'unavailable' ? (
        <Callout tone="warning" title="No key store on this computer">
          The access stays in memory only and is forgotten when the plugin stops.
        </Callout>
      ) : null}
      <Input
        label="Teamwork address"
        placeholder="yourcompany.teamwork.com"
        value={read(address)}
        onChange={(value) => set(address, value)}
      />
      <Input
        label="API key or token"
        type="password"
        value={read(secret)}
        onChange={(value) => set(secret, value)}
        onSubmit={() => void submitConnect()}
      />
      {error ? <Text tone="danger">{error}</Text> : null}
      <Button onPress={() => void submitConnect()} disabled={read(connecting)} icon="plug">
        {read(connecting) ? 'Connecting...' : 'Connect'}
      </Button>
      <Text muted size="sm">
        API key: {API_KEY_HELP}
      </Text>
      <Text muted size="sm">
        A token also lets your agents use Teamwork. Get it with Teamwork's token tool.
      </Text>
      <TokenTool />
    </Stack>
  )
}

const FILTERS: { value: QuickFilter; label: string }[] = [
  { value: 'all', label: 'Any due date' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'today', label: 'Due today' },
  { value: 'thisweek', label: 'Due this week' }
]

const WHOSE: { value: AssigneeFilter; label: string }[] = [
  { value: 'me', label: 'My tasks' },
  { value: 'meAndUnassigned', label: 'Mine and unassigned' },
  { value: 'unassigned', label: 'Unassigned' },
  { value: 'following', label: 'Following' },
  { value: 'everyone', label: 'Everyone' }
]

function today(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function dueBadge(due: string | null) {
  if (!due) return null
  const day = today()
  const label = new Date(`${due}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (due < day) return <Badge tone="danger">Overdue {label}</Badge>
  if (due === day) return <Badge tone="warning">Today</Badge>
  return <Badge>{label}</Badge>
}

function activeLinks(): LinkView[] {
  return read(links).filter((link) => link.state !== 'gone')
}

function linkOf(taskId: number): LinkView | undefined {
  return activeLinks().find((link) => link.taskId === taskId)
}

function agentBadge(link: LinkView) {
  const state = STATE_LABEL[link.state]
  return <Badge tone={state.tone}>{`${link.agent}: ${state.text.toLowerCase()}`}</Badge>
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function commentBadge(task: TaskRow) {
  const stats = task.commentStats
  if (!stats?.total) return null
  if (stats.unread) return <Badge tone="accent">{plural(stats.unread, 'new comment')}</Badge>
  return <Badge>{plural(stats.total, 'comment')}</Badge>
}

/** Whose the task is, shown only when it is not just mine. */
function ownerText(task: TaskRow): string | null {
  const me = read(accountAtom)?.account?.userId
  if (!task.assigned) return null
  if (task.assigneeIds.length === 1 && task.assigneeIds[0] === me) return null
  return task.assigneeNames.length ? task.assigneeNames.join(', ') : 'A team'
}

function TaskItem({ task }: { task: TaskRow }) {
  const link = linkOf(task.id)
  const owner = ownerText(task)
  const description = [task.projectName, owner].filter(Boolean).join(', ')
  return (
    <ListItem title={task.name} description={description || undefined} onPress={() => void openTask(task.id)}>
      <Row gap="xs" wrap>
        {link ? agentBadge(link) : null}
        {task.assigned ? null : <Badge>Unassigned</Badge>}
        {commentBadge(task)}
        {dueBadge(task.dueDate)}
        {task.stageName ? <Badge tone="accent">{task.stageName}</Badge> : null}
        {task.priority === 'high' ? <Badge tone="danger">High</Badge> : null}
      </Row>
    </ListItem>
  )
}

function TasksView() {
  const data = read(page)
  const error = read(listError)
  const isLoading = read(loading)
  const projectOptions = [{ value: 'all', label: 'All projects' }, ...data.projects.map((project) => ({ value: String(project.id), label: project.name }))]
  return (
    <Stack gap="sm">
      <Row gap="xs">
        <Box grow>
          <Select
            label="Whose tasks"
            labelHidden
            value={read(assignee)}
            options={WHOSE}
            onChange={(value) => {
              set(assignee, value as AssigneeFilter)
              void loadTasks()
            }}
          />
        </Box>
        <Box grow>
          <Select
            label="Due"
            labelHidden
            value={read(filter)}
            options={FILTERS}
            onChange={(value) => {
              set(filter, value as QuickFilter)
              void loadTasks()
            }}
          />
        </Box>
        <IconButton icon="refresh" label="Refresh" disabled={isLoading} onPress={() => void refreshAll()} />
      </Row>
      <Input
        label="Search tasks"
        labelHidden
        type="search"
        placeholder="Search tasks"
        value={read(search)}
        onChange={(value) => set(search, value)}
        onSubmit={() => void loadTasks()}
      />
      {data.projects.length > 1 || read(projectFilter) ? (
        <Select
          label="Project"
          labelHidden
          value={read(projectFilter) ? String(read(projectFilter)) : 'all'}
          options={projectOptions}
          onChange={(value) => {
            set(projectFilter, value === 'all' ? null : Number(value))
            void loadTasks()
          }}
        />
      ) : null}
      <SetupHint />
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {isLoading && data.tasks.length === 0 ? <Skeleton lines={4} label="Loading tasks" /> : null}
      {!isLoading && !error && data.tasks.length === 0 ? (
        <EmptyState icon="check" title="No tasks here" description="Open tasks that match the filters show up here." />
      ) : null}
      {data.tasks.length > 0 ? (
        <List label="Tasks">
          {data.tasks.map((task) => (
            <TaskItem key={`task-${task.id}`} task={task} />
          ))}
        </List>
      ) : null}
      {data.hasMore ? (
        <Button variant="ghost" disabled={isLoading} onPress={() => void loadTasks(true)}>
          {isLoading ? 'Loading...' : 'Load more'}
        </Button>
      ) : null}
    </Stack>
  )
}

async function showStartForm(taskId: number): Promise<void> {
  const open = watchOpen(taskId)
  await act('options', async () => {
    const options = await plugin.request('start.options', { taskId })
    if (options.projects.length === 0) throw new Error('Add a Git repository to Orca first: the task gets its own workspace in it.')
    if (open()) set(startForm, options)
    return null
  })
}

async function runStart(taskId: number): Promise<void> {
  const form = read(startForm)
  if (!form?.projectId) return
  const { projectId } = form
  const project = form.projects.find((option) => option.id === projectId)
  const open = watchOpen(taskId)
  await act('start', async () => {
    const result = await plugin.request(
      'start.run',
      { account: shownAccount(), taskId, projectId, hostId: project?.hostId ?? null, agent: form.agent, moveToStageId: form.moveToStageId, name: form.name, skipSetup: form.skipSetup === true },
      { timeoutMs: 120_000 }
    )
    if (open()) set(startForm, null)
    void loadLinks()
    return result.warning ? { tone: 'warning', text: result.warning } : 'Workspace created. The agent is starting.'
  })
}

function stageOptionsOf(stages: TaskDetail['stages']): { value: string; label: string }[] {
  return stages.map((stage) => ({ value: String(stage.id), label: stage.name }))
}

function StartForm({ taskId }: { taskId: number }) {
  const form = read(startForm)
  const task = read(detail)
  if (!form || !task) return null
  const stageOptions = [{ value: 'none', label: "Don't move" }, ...stageOptionsOf(task.stages)]
  return (
    <Box border padding="sm" radius="md">
      <Stack gap="sm">
        <Text weight="semibold">Start work in Orca</Text>
        <Select
          label="Orca project"
          placeholder="Choose a project"
          value={form.projectId ?? undefined}
          options={form.projects.map((project) => ({ value: project.id, label: project.name }))}
          onChange={(value) => set(startForm, { ...form, projectId: value || null })}
        />
        <Input
          label="Workspace and branch name"
          value={form.name}
          maxLength={200}
          onChange={(value) => set(startForm, { ...form, name: value })}
        />
        <Text muted size="xs">
          Orca adds its own branch prefix if you set one in Orca. The default name comes from the plugin's Workspace name setting.
        </Text>
        <Select
          label="Agent"
          value={form.agent}
          options={form.agents.map((agent) => ({ value: agent, label: agent }))}
          onChange={(value) => set(startForm, { ...form, agent: value })}
        />
        {task.stages.length > 0 ? (
          <Select
            label="Move task to"
            value={form.moveToStageId ? String(form.moveToStageId) : 'none'}
            options={stageOptions}
            onChange={(value) => set(startForm, { ...form, moveToStageId: value === 'none' ? null : Number(value) })}
          />
        ) : null}
        <Checkbox
          label="Skip the project's setup"
          description="For a project set to ask before its setup script runs: Orca cannot ask from a plugin."
          checked={form.skipSetup === true}
          onChange={(checked) => set(startForm, { ...form, skipSetup: checked })}
        />
        <Row gap="xs">
          <Button key="start-run" icon="play" disabled={!form.projectId || !form.name.trim() || read(busy) !== null} onPress={() => void runStart(taskId)}>
            {read(busy) === 'start' ? 'Starting...' : 'Start'}
          </Button>
          <Button variant="ghost" onPress={() => set(startForm, null)}>
            Cancel
          </Button>
        </Row>
        <Text muted size="xs">
          Creates a workspace (branch and worktree) and starts the agent with the task.
        </Text>
      </Stack>
    </Box>
  )
}

function WorkspaceBox({ link }: { link: LinkView }) {
  return (
    <Box border padding="sm" radius="md">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs">
          <Text weight="semibold" truncate>
            {link.workspaceName || link.branch || 'Workspace'}
          </Text>
          {agentBadge(link)}
        </Row>
        <Row>
          <Button icon="open-external" onPress={() => void openWorkspace(link.taskId)}>
            Open workspace
          </Button>
        </Row>
      </Stack>
    </Box>
  )
}

function Comments({ task }: { task: TaskDetail }) {
  const comments = task.comments
  return (
    <Stack gap="sm">
      <Text weight="semibold">{comments?.length ? `Comments (${comments.length}${task.moreComments ? '+' : ''})` : 'Comments'}</Text>
      {task.moreComments ? <Text muted size="xs">Only the newest {comments?.length} are here. Older ones are in Teamwork.</Text> : null}
      {!comments ? <Text muted>Comments could not be loaded.</Text> : null}
      {comments && comments.length === 0 ? <Text muted>No comments yet.</Text> : null}
      {comments?.map((comment) => (
        <Box key={String(comment.id)} border padding="sm" radius="md">
          <Stack gap="xs">
            <Row gap="xs" align="center" wrap>
              <Text size="sm" weight="semibold">
                {comment.author}
              </Text>
              {comment.postedAt ? <RelativeTime at={Date.parse(comment.postedAt)} muted /> : null}
              {comment.unread ? <Badge tone="accent">New</Badge> : null}
            </Row>
            <Markdown content={comment.text || '(empty)'} />
          </Stack>
        </Box>
      ))}
    </Stack>
  )
}

/** Opening a task from a list that is then left (Settings, In progress, a hidden panel) is not reading it. */
function markCommentsWhenSeen(task: TaskDetail | null): void {
  if (!task?.comments?.some((comment) => comment.unread)) return
  if (read(view) !== 'tasks' || read(setupOpen) || (panelVisible && !read(panelVisible))) return
  queueMicrotask(() => markShownComments(task))
}

function DetailView({ id }: { id: number }) {
  const task = read(detail)
  markCommentsWhenSeen(task)
  const error = read(detailError)
  const working = read(busy)
  const link = linkOf(id)
  const facts = task
    ? [
        task.projectName && { label: 'Project', value: task.tasklistName ? `${task.projectName} / ${task.tasklistName}` : task.projectName },
        task.dueDate && { label: 'Due', value: task.dueDate, tone: task.dueDate < today() ? ('danger' as const) : undefined },
        task.priority && { label: 'Priority', value: task.priority }
      ].filter((fact) => !!fact)
    : []
  return (
    <Stack gap="sm">
      <Row justify="between" align="start" gap="xs">
        {task ? <Heading level={2}>{task.name}</Heading> : <Text muted>Task</Text>}
        <IconButton icon="close" label="Back to tasks" tooltip="Back to tasks" size="sm" variant="ghost" onPress={closeTask} />
      </Row>
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {!task && !error ? <Skeleton lines={5} label="Loading task" /> : null}
      {task ? (
        <Stack gap="sm">
          {facts.length > 0 ? <KeyValue items={facts} /> : null}
          {link ? (
            <WorkspaceBox link={link} />
          ) : read(startForm) ? (
            <StartForm taskId={id} />
          ) : (
            <Row>
              <Button icon="play" disabled={working !== null} onPress={() => void showStartForm(id)}>
                {working === 'options' ? 'Loading...' : 'Start work in Orca'}
              </Button>
            </Row>
          )}
          {task.stages.length > 0 ? (
            <Select
              label="Stage"
              value={task.stageId ? String(task.stageId) : undefined}
              placeholder="Backlog"
              disabled={working !== null}
              options={stageOptionsOf(task.stages)}
              onChange={(value) =>
                void act('move', async () => {
                  if (!task.workflowId || !value) return null
                  const open = watchOpen(id)
                  const moved = await plugin.request('tasks.move', { account: shownAccount(), id, workflowId: task.workflowId, stageId: Number(value) })
                  if (open()) set(detail, { ...moved, comments: task.comments, moreComments: task.moreComments })
                  void loadTasks()
                  return 'Stage changed.'
                })
              }
            />
          ) : null}
          <Row gap="xs" wrap>
            <Button variant="outline" size="sm" icon="open-external" onPress={() => void shell.openExternal(task.url)}>
              Open in Teamwork
            </Button>
            {task.canComplete ? (
              <Button
                variant="outline"
                size="sm"
                icon="check"
                disabled={working !== null}
                onPress={() =>
                  void act('complete', async () => {
                    const open = watchOpen(id)
                    await plugin.request('tasks.complete', { account: shownAccount(), id })
                    if (open()) closeTask()
                    void loadTasks()
                    return 'Task completed.'
                  })
                }
              >
                Complete
              </Button>
            ) : null}
          </Row>
          <Separator />
          <Text weight="semibold">Description</Text>
          {task.description ? <Markdown content={task.description} /> : <Text muted>No description.</Text>}
          <Separator />
          <Comments task={task} />
          <Textarea
            label="Comment"
            rows={3}
            maxLength={10_000}
            value={read(commentDraft)}
            // Locked while posting, so the box cleared afterwards holds only what was sent.
            disabled={working === 'comment'}
            onChange={(value) => set(commentDraft, value)}
          />
          <Row>
            <Button
              variant="outline"
              size="sm"
              disabled={working !== null || !read(commentDraft).trim()}
              onPress={() =>
                void act('comment', async () => {
                  const open = watchOpen(id)
                  const body = read(commentDraft)
                  await plugin.request('tasks.comment', { account: shownAccount(), id, body })
                  if (!open()) return 'Comment posted.'
                  set(commentDraft, '')
                  try {
                    const fresh = await plugin.request('tasks.get', { id })
                    if (open()) set(detail, fresh)
                    return 'Comment posted.'
                  } catch {
                    return 'Comment posted. Open the task again to see it.'
                  }
                })
              }
            >
              {working === 'comment' ? 'Posting...' : 'Post comment'}
            </Button>
          </Row>
        </Stack>
      ) : null}
    </Stack>
  )
}

const STATE_LABEL: Record<LinkView['state'], { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }> = {
  working: { text: 'Working', tone: 'accent' },
  'needs-you': { text: 'Needs you', tone: 'warning' },
  done: { text: 'Done', tone: 'success' },
  idle: { text: 'Idle', tone: 'neutral' },
  gone: { text: 'Workspace removed', tone: 'neutral' }
}

function ProgressView() {
  const items = activeLinks()
  if (items.length === 0) {
    return <EmptyState icon="agent" title="Nothing in progress" description="Start work on a task and it shows up here with its agent's status." />
  }
  return (
    <List label="Tasks in progress">
      {items.map((link) => {
        const state = STATE_LABEL[link.state]
        return (
          <ListItem key={String(link.taskId)} title={link.taskName} description={`${link.agent} in ${link.workspaceName || link.branch || 'its workspace'}`}>
            <Row justify="between" align="center" gap="xs">
              <Text size="xs" muted>
                <Badge tone={state.tone}>{state.text}</Badge> {link.lastActivityAt ? <RelativeTime at={link.lastActivityAt} muted /> : null}
              </Text>
              <Row gap="xs">
                <IconButton
                  icon="open-external"
                  label="Open workspace"
                  tooltip="Open workspace"
                  size="sm"
                  variant="outline"
                  onPress={() => void openWorkspace(link.taskId)}
                />
                <IconButton icon="file-text" label="Task details" tooltip="Task details" size="sm" variant="ghost" onPress={() => void openTaskFromLink(link.taskId)} />
              </Row>
            </Row>
          </ListItem>
        )
      })}
    </List>
  )
}

function openWorkspace(taskId: number): Promise<void> {
  return act('open', async () => (await plugin.request('links.open', { taskId }), null))
}

function openTaskFromLink(taskId: number): Promise<void> {
  set(view, 'tasks')
  return openTask(taskId)
}

function setupState(): 'added' | 'later' | undefined {
  const account = read(accountAtom)?.account
  return account ? read(mcpSetup)[account.origin] : undefined
}

function markSetup(value: 'added' | 'later' | null): void {
  const account = read(accountAtom)?.account
  if (!account) return
  const { [account.origin]: _old, ...rest } = read(mcpSetup)
  set(mcpSetup, value ? { ...rest, [account.origin]: value } : rest)
}

function SetupHint() {
  if (setupState()) return null
  return (
    <Callout tone="accent" title="Let your agents read Teamwork">
      <Stack gap="xs">
        <Text size="sm">With Teamwork's MCP server in Orca, agents read the whole task and its comments and post a summary when they finish.</Text>
        <Row gap="xs">
          <Button size="sm" onPress={() => set(setupOpen, true)}>
            Set up
          </Button>
          <Button size="sm" variant="ghost" onPress={() => markSetup('later')}>
            Not now
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function SettingsView() {
  const account = read(accountAtom)?.account
  const added = setupState() === 'added'
  return (
    <Stack gap="md">
      {account ? (
        <Stack gap="xs">
          <Text weight="semibold">Account</Text>
          <KeyValue
            items={[
              { label: 'Name', value: account.name },
              { label: 'Site', value: new URL(account.origin).host },
              { label: 'Access', value: account.authKind === 'token' ? 'Token' : 'API key' }
            ]}
          />
          <Row>
            <Button variant="outline" size="sm" icon="plug" disabled={read(busy) !== null} onPress={() => void disconnectAccount()}>
              Disconnect
            </Button>
          </Row>
        </Stack>
      ) : null}
      <Separator />
      <Text weight="semibold">Teamwork for agents</Text>
      {account && added ? (
        <Stack gap="xs">
          <Text size="sm">
            Agents use the MCP server {mcpServerName(account.origin)} from Orca's settings. When you disconnect or change the token here, update or
            remove it there too.
          </Text>
          {read(stepsOpen) ? null : (
            <Row>
              <Button variant="ghost" size="sm" onPress={() => set(stepsOpen, true)}>
                Show the setup steps
              </Button>
            </Row>
          )}
        </Stack>
      ) : null}
      {added && !read(stepsOpen) ? null : <SetupSteps />}
    </Stack>
  )
}

function SetupSteps() {
  const account = read(accountAtom)?.account
  const config = read(mcpConfig)
  return (
    <Stack gap="md">
      <Text>
        Agents in Orca can read tasks and post comments through Teamwork's MCP server. They cannot delete anything: the server has no delete tools.
      </Text>
      <Stack gap="xs">
        <Text weight="semibold">1. Turn on MCP in Teamwork</Text>
        <Text muted size="sm">
          A Teamwork admin turns it on once for the site: Settings, AI.
        </Text>
      </Stack>
      {account?.authKind === 'token' ? (
        <Stack gap="xs">
          <Text weight="semibold">2. Add the server to Orca</Text>
          <Text muted size="sm">
            Orca Settings, MCP servers, Add a server, Custom server: paste the whole configuration below and choose Add. Orca keeps the token private
            and gives the server to every agent it starts.
          </Text>
          {config ? (
            <Textarea label="Configuration (contains your token)" rows={4} value={config} />
          ) : (
            <Row>
              <Button
                variant="outline"
                icon="code"
                onPress={() =>
                  void act('mcp', async () => {
                    const stillSameAccount = watchAccount()
                    const { config } = await plugin.request('mcp.config')
                    // The answer holds a token: not for another account, nor for Settings closed meanwhile.
                    if (stillSameAccount() && read(setupOpen)) set(mcpConfig, config)
                    return null
                  })
                }
              >
                Show configuration
              </Button>
            </Row>
          )}
          <Row>
            <Button
              icon="check"
              onPress={() => {
                markSetup('added')
                closeSettings()
              }}
            >
              Done, I added it
            </Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap="xs">
          <Text weight="semibold">2. Get a token</Text>
          <Text muted size="sm">
            The MCP server does not accept API keys. Get a token, press Disconnect above and connect again with it. This page then shows the
            configuration for Orca.
          </Text>
          <TokenTool />
        </Stack>
      )}
    </Stack>
  )
}

async function disconnectAccount(): Promise<void> {
  await act('disconnect', async () => {
    showAccount(await plugin.request('account.disconnect'))
    set(mcpConfig, null)
    set(setupOpen, false)
    set(tokenTool, { state: 'idle' })
    forgetAccountView()
    return null
  })
}

function closeSettings(): void {
  set(setupOpen, false)
  set(stepsOpen, false)
  set(mcpConfig, null)
}

function Header() {
  const account = read(accountAtom)?.account
  if (!account) return null
  if (read(setupOpen)) {
    return (
      <Row justify="between" align="center">
        <Text weight="semibold">Settings</Text>
        <IconButton icon="close" label="Close settings" size="sm" variant="ghost" onPress={closeSettings} />
      </Row>
    )
  }
  return (
    <Row justify="between" align="center">
      <Text muted size="sm" truncate>
        {account.name}, {new URL(account.origin).host}
      </Text>
      <IconButton icon="settings" label="Settings" size="sm" variant="ghost" onPress={() => set(setupOpen, true)} />
    </Row>
  )
}

export default function Panel() {
  refreshWhenShownAgain()
  const state = read(accountAtom)
  const failure = read(accountError)
  if (!state && failure) {
    return (
      <Callout tone="danger" title="Could not load the Teamwork account">
        <Stack gap="sm">
          <Text>{failure}</Text>
          <Button onPress={() => void loadAccount()}>Try again</Button>
        </Stack>
      </Callout>
    )
  }
  if (!state) return <Skeleton lines={3} label="Loading" />
  if (!state.account || state.needsReconnect) return <ConnectView />
  const banner = read(notice)
  const selected = read(selectedId)
  const inProgress = activeLinks().length
  return (
    <Stack gap="sm">
      <Header />
      {banner ? (
        <Callout tone={banner.tone}>
          <Row justify="between" align="center">
            <Text>{banner.text}</Text>
            <IconButton icon="close" label="Dismiss" size="xs" variant="ghost" onPress={() => set(notice, null)} />
          </Row>
        </Callout>
      ) : null}
      {read(setupOpen) ? (
        <SettingsView />
      ) : (
        <Tabs label="Sections" value={read(view) === 'progress' ? 'progress' : 'tasks'} onChange={(value) => set(view, value as View)}>
          <Tab value="tasks" label="Tasks" icon="check">
            {selected ? <DetailView id={selected} /> : <TasksView />}
          </Tab>
          <Tab value="progress" label={`In progress${inProgress ? ` (${inProgress})` : ''}`} icon="agent">
            <ProgressView />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
