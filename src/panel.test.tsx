// The panel against a stand-in worker (`requests`), as a person uses it.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { AccountState, TaskDetail } from './protocol.ts'

const CONNECTED: AccountState = {
  account: { origin: 'https://acme.teamwork.com', userId: 7, name: 'Jan Novak', authKind: 'apikey' },
  needsReconnect: false,
  protection: 'os-keyring'
}
const TASK = { id: 42, name: 'Fix login', url: 'https://acme.teamwork.com/app/tasks/42', projectId: 3, projectName: 'Web App', tasklistName: 'Sprint', dueDate: '2020-01-01', priority: 'high', stageName: null, assigneeIds: [7], assigneeNames: ['Jan Novak'], assigned: true }
const DETAIL: TaskDetail = { ...TASK, description: 'Steps to fix', workflowId: 5, stageId: null, stages: [{ id: 1, name: 'To do' }, { id: 2, name: 'In progress' }], canComplete: true }

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

test('connects and then lists the tasks; the secret never stays in the panel', async () => {
  let state: AccountState = { account: null, needsReconnect: false, protection: 'os-keyring' }
  const host = mockHost({
    requests: {
      'account.get': () => state,
      'account.connect': ({ address, secret }) => {
        assert.equal(address, 'acme')
        assert.equal(secret, 'key123')
        state = CONNECTED
        return state
      },
      'tasks.list': () => ({ tasks: [TASK], hasMore: false, projects: [{ id: 3, name: 'Web App' }] }),
      'links.list': () => []
    }
  })
  panel = await mount(panelModule, { host })
  await panel.type({ label: 'Teamwork address' }, 'acme')
  await panel.type({ label: 'API key or token' }, 'key123')
  await panel.press({ text: 'Connect' })
  assert.ok(panel.find({ testId: 'task-42' }))
  assert.ok(panel.find({ text: /Overdue/ }))
  assert.equal(JSON.stringify(panel.persisted).includes('key123'), false)
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('shows why connecting failed', async () => {
  const host = mockHost({
    requests: {
      'account.get': () => ({ account: null, needsReconnect: false, protection: 'os-keyring' }),
      'account.connect': () => {
        throw new Error('Teamwork at acme.teamwork.com did not accept this API key or token.')
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.type({ label: 'Teamwork address' }, 'acme')
  await panel.type({ label: 'API key or token' }, 'bad')
  await panel.press({ text: 'Connect' })
  assert.ok(panel.find({ text: /did not accept/ }))
})

test('starts work on a task from its detail', async () => {
  let started: unknown = null
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': () => ({ tasks: [TASK], hasMore: false, projects: [] }),
      'links.list': () => [],
      'tasks.get': () => DETAIL,
      'start.options': () => ({ projects: [{ id: 'p1', name: 'web-app', hostId: 'local' }], agents: ['claude', 'codex'], projectId: 'p1', agent: 'claude', moveToStageId: 2, name: 'tw-42-fix-login' }),
      'start.run': (input) => {
        started = input
        return { workspaceId: 'w1', warning: null }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ testId: 'task-42' })
  assert.ok(panel.find({ text: /Steps to fix/ }))
  await panel.press({ text: 'Start work in Orca' })
  await panel.select({ label: 'Agent' }, 'codex')
  await panel.type({ label: 'Workspace and branch name' }, '42', { replace: true })
  await panel.press({ testId: 'start-run' })
  assert.deepEqual(started, { account: { origin: 'https://acme.teamwork.com', userId: 7 }, taskId: 42, projectId: 'p1', hostId: 'local', agent: 'codex', moveToStageId: 2, name: '42', skipSetup: false })
  assert.ok(panel.find({ text: /Workspace created/ }))
  assert.deepEqual(panel.errors, [])
})

test('an API key account is told in Settings how to get a token for agents', async () => {
  const host = mockHost({
    requests: { 'account.get': () => CONNECTED, 'tasks.list': () => ({ tasks: [], hasMore: false, projects: [] }), 'links.list': () => [] }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ label: 'Settings' })
  assert.ok(panel.find({ text: /does not accept API keys/ }))
  assert.equal(panel.find({ text: 'Show configuration' }), null)
})

test('tells a person without Node.js how to get the token tool running', async () => {
  const host = mockHost({
    requests: {
      'account.get': () => ({ account: null, needsReconnect: false, protection: 'os-keyring' }),
      'token.tool.start': () => {
        throw new Error('Get a token needs Node.js 20 or newer, and Orca could not find it on this computer.')
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ text: 'Get a token' })
  assert.ok(panel.find({ text: /needs Node.js/ }))
  assert.ok(panel.find({ text: 'Get a token' }), 'the button stays to try again')
})

test('the agent setup hint leads to Settings and goes away once the server is added', async () => {
  const host = mockHost({
    requests: {
      'account.get': () => ({ ...CONNECTED, account: { ...CONNECTED.account!, authKind: 'token' } }),
      'tasks.list': () => ({ tasks: [], hasMore: false, projects: [] }),
      'links.list': () => [],
      'mcp.config': () => ({ authKind: 'token', config: '{"mcpServers":{}}' })
    }
  })
  panel = await mount(panelModule, { host })
  await panel.press({ text: 'Set up' })
  await panel.press({ text: 'Show configuration' })
  assert.ok(panel.find({ label: 'Configuration (contains your token)' }))
  await panel.press({ text: 'Done, I added it' })
  assert.equal(panel.find({ text: 'Set up' }), null)
  await panel.press({ label: 'Settings' })
  assert.ok(panel.find({ text: /teamwork-acme/ }))
  await panel.press({ label: 'Close settings' })
  assert.ok(panel.find({ label: 'Sections' }))
  assert.deepEqual(panel.errors, [])
})

test('a task that already has a workspace offers to open it instead of starting again', async () => {
  const opened: number[] = []
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': () => ({ tasks: [TASK], hasMore: false, projects: [] }),
      'links.list': () => [
        { taskId: 42, taskName: 'Fix login', url: '', workspaceId: 'w1', workspaceName: 'tw-42-fix-login', branch: 'b', agent: 'claude', state: 'working', lastActivityAt: 1 }
      ],
      'tasks.get': () => DETAIL,
      'links.open': ({ taskId }) => {
        opened.push(taskId)
        return { ok: true }
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: 'claude: working' }))
  await panel.press({ testId: 'task-42' })
  assert.ok(panel.find({ text: 'Open workspace' }))
  assert.equal(panel.find({ text: 'Start work in Orca' }), null)
  await panel.select({ label: 'Sections' }, 'progress')
  await panel.press({ label: 'Open workspace' })
  assert.deepEqual(opened, [42])
  await panel.press({ label: 'Task details' })
  assert.ok(panel.find({ text: 'Open workspace' }), 'back on the task detail with its workspace')
  assert.deepEqual(panel.errors, [])
})

test('the list counts new comments and the detail shows them', async () => {
  const marked: number[] = []
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': () => ({ tasks: [{ ...TASK, commentStats: { total: 2, unread: 1 } }], hasMore: false, projects: [] }),
      'links.list': () => [],
      'tasks.get': () => ({
        ...DETAIL,
        comments: [
          { id: 8, author: 'Jan Novak', postedAt: '2026-12-04T10:00:00Z', text: 'First', unread: false },
          { id: 9, author: 'Eva Mala', postedAt: '2026-12-05T10:00:00Z', text: 'Second', unread: true }
        ],
        moreComments: false
      }),
      'comments.markRead': ({ ids }) => {
        marked.push(...ids)
        return { marked: ids }
      }
    }
  })
  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ text: '1 new comment' }))
  await panel.setVisible(false)
  await panel.press({ testId: 'task-42' })
  assert.deepEqual(marked, [], 'a detail nobody sees reads nothing')
  await panel.setVisible(true)
  await panel.settled()
  assert.ok(panel.find({ text: 'Comments (2)' }))
  assert.ok(panel.find({ text: 'Eva Mala' }))
  assert.ok(panel.find({ text: 'New' }))
  await panel.press({ label: 'Back to tasks' })
  assert.ok(panel.find({ text: '2 comments' }), 'opening the task read its comments')
  assert.deepEqual(marked, [9])
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.refusals, [])
})

test('a comment Teamwork refused to mark stays unread and is tried again on the next open, not on every render', async () => {
  const calls: number[][] = []
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': () => ({ tasks: [{ ...TASK, commentStats: { total: 2, unread: 2 } }], hasMore: false, projects: [] }),
      'links.list': () => [],
      'tasks.get': () => ({
        ...DETAIL,
        comments: [
          { id: 18, author: 'Jan Novak', postedAt: '2026-12-04T10:00:00Z', text: 'First', unread: true },
          { id: 19, author: 'Eva Mala', postedAt: '2026-12-05T10:00:00Z', text: 'Second', unread: true }
        ],
        moreComments: false
      }),
      'comments.markRead': ({ ids }) => {
        calls.push(ids)
        return { marked: ids.filter((id) => id !== 19) }
      }
    }
  })
  // Ids differ from the other tests: the panel module, and what it marked, outlives a mount.
  panel = await mount(panelModule, { host })
  await panel.press({ testId: 'task-42' })
  await panel.settled()
  await panel.type({ label: 'Comment' }, 'Looking at it')
  await panel.settled()
  assert.deepEqual(calls, [[18, 19]], 'typing does not send the refused one again')
  await panel.press({ label: 'Back to tasks' })
  assert.ok(panel.find({ text: '1 new comment' }), 'only the marked one stops counting')
  await panel.press({ testId: 'task-42' })
  await panel.settled()
  assert.deepEqual(calls, [[18, 19], [19]])
  await panel.press({ label: 'Back to tasks' })
  assert.ok(panel.find({ text: '1 new comment' }), 'the marked one is not subtracted twice')
  assert.deepEqual(panel.errors, [])
})

test('a list that was loading while comments got marked read is loaded again', async () => {
  let read = false
  let lists = 0
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': async () => {
        lists++
        // Teamwork answers with what it knew when the request arrived, and slower than the mark.
        const unread = read ? 0 : 1
        await new Promise((resolve) => setTimeout(resolve, 20))
        return { tasks: [{ ...TASK, commentStats: { total: 1, unread } }], hasMore: false, projects: [] }
      },
      'links.list': () => [],
      'tasks.get': () => ({
        ...DETAIL,
        comments: [{ id: 28, author: 'Eva Mala', postedAt: '2026-12-05T10:00:00Z', text: 'Hi', unread: true }],
        moreComments: false
      }),
      'comments.markRead': ({ ids }) => {
        read = true
        return { marked: ids }
      }
    }
  })
  panel = await mount(panelModule, { host })
  await panel.setVisible(false)
  await panel.press({ testId: 'task-42' })
  await panel.setVisible(true)
  await panel.settled()
  await panel.press({ label: 'Back to tasks' })
  assert.ok(panel.find({ text: '1 comment' }), 'the read comment does not come back as new')
  assert.equal(lists, 3)
  assert.deepEqual(panel.errors, [])
})

test('a panel that waited for a reconnect loads the tasks once another panel reconnects', async () => {
  let lists = 0
  const host = mockHost({
    requests: {
      'account.get': () => ({ ...CONNECTED, needsReconnect: true }),
      'tasks.list': () => {
        lists++
        return { tasks: [TASK], hasMore: false, projects: [] }
      },
      'links.list': () => []
    }
  })
  panel = await mount(panelModule, { host })
  const before = lists
  await panel.post('account.changed', CONNECTED)
  await panel.settled()
  assert.equal(lists, before + 1)
  assert.ok(panel.find({ testId: 'task-42' }))
  assert.deepEqual(panel.errors, [])
})

test('Load more continues the list shown, not a search that was typed but not applied', async () => {
  const asked: { search: string; page: number }[] = []
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': ({ search, page }) => {
        asked.push({ search, page })
        return { tasks: [{ ...TASK, id: 40 + page }], hasMore: page === 1, projects: [] }
      },
      'links.list': () => []
    }
  })
  panel = await mount(panelModule, { host })
  await panel.type({ label: 'Search tasks' }, 'login')
  await panel.press({ text: 'Load more' })
  assert.deepEqual(asked, [
    { search: '', page: 1 },
    { search: '', page: 2 }
  ])
  assert.deepEqual(panel.errors, [])
})

test('coming back to the panel reloads the task list', async () => {
  let lists = 0
  const host = mockHost({
    requests: {
      'account.get': () => CONNECTED,
      'tasks.list': () => {
        lists++
        return { tasks: [TASK], hasMore: false, projects: [] }
      },
      'links.list': () => []
    }
  })
  panel = await mount(panelModule, { host })
  assert.equal(lists, 1)
  await panel.setVisible(false)
  assert.equal(lists, 1, 'hiding it does not load anything')
  await panel.setVisible(true)
  await panel.settled()
  assert.equal(lists, 2)
  assert.deepEqual(panel.errors, [])
})
