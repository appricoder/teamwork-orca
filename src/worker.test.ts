// The worker against a fake Teamwork API and Orca's mock host.
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { call } from './teamwork.ts'
import { fakeTeamwork, type FakeRoute } from './test-fetch.ts'
import * as main from './worker'

const ORIGIN = 'https://acme.teamwork.com'
const ACCOUNT = { origin: ORIGIN, userId: 7, name: 'Jan Novak', authKind: 'apikey' }
const SECRETS = { [`access:${ORIGIN}`]: JSON.stringify({ secret: 'key123', authKind: 'apikey', userId: 7 }) }
const me: FakeRoute = (call) => (call.auth === `Basic ${btoa('key123:x')}` || call.auth === 'Bearer tkn.abc' ? { json: { person: { id: 7, firstName: 'Jan', lastName: 'Novak' } } } : { status: 401 })

function taskPayload(stageId: number) {
  return {
    task: { id: 42, name: 'Fix login', description: '<p>Steps</p>', priority: 'high', dueDate: '2026-12-04', tasklistId: 10, workflowStages: [{ workflowId: 5, stageId }] },
    included: { projects: { 3: { id: 3, name: 'Web App' } }, tasklists: { 10: { id: 10, name: 'Sprint', projectId: 3 } } }
  }
}
const stages: FakeRoute = () => ({ json: { stages: [{ id: 2, name: 'In progress', displayOrder: 2 }, { id: 1, name: 'To do', displayOrder: 1 }] } })

let restore = () => {}
afterEach(() => restore())

test('connects with an API key, keeps it only in secrets and scopes the account', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/me.json': me })
  restore = api.restore
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(main, { host })
  const state = await worker.request('account.connect', { address: 'acme', secret: ' key123 ' })
  assert.deepEqual(state.account, ACCOUNT)
  assert.deepEqual(host.data().secrets, { [`access:${ORIGIN}`]: JSON.stringify({ secret: 'key123', authKind: 'apikey', userId: 7 }) })
  assert.equal(JSON.stringify(host.data().storage).includes('key123'), false)
  assert.deepEqual(worker.posts.map((post) => post.event), ['account.changed', 'links.changed'])
  assert.deepEqual(worker.refusals, [])
})

test('falls back to a token when the value is not an API key', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/me.json': me })
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } }) })
  const state = await worker.request('account.connect', { address: 'acme.teamwork.com', secret: 'tkn.abc' })
  assert.equal(state.account?.authKind, 'token')
  await assert.rejects(worker.request('account.connect', { address: 'acme', secret: 'wrong' }), /did not accept/)
  const calls = api.calls.length
  await assert.rejects(worker.request('account.connect', { address: 'acme', secret: '\u201ckey123\u201d' }), /special characters/)
  assert.equal(api.calls.length, calls, 'a key pasted with typographic quotes never reaches Teamwork')
})

test('a connect that cannot save the account keeps the access the saved account uses', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/me.json': (call) => ({ json: { person: { id: call.auth === 'Bearer tkn.other' ? 8 : 7 } } }) })
  restore = api.restore
  const host = mockHost({
    storage: { account: ACCOUNT },
    secrets: SECRETS,
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'storage.set': ({ key }: { key: string }) => {
        if (key === 'account') throw hostError('too_large', 'The plugin store is full.')
        return { ok: true }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('account.connect', { address: 'acme', secret: 'tkn.other' }), /store is full/)
  assert.deepEqual(host.data().secrets, SECRETS)
})

test('a connect that cannot read the access it would replace changes nothing', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/me.json': () => ({ json: { person: { id: 8 } } }) })
  restore = api.restore
  const host = mockHost({
    storage: { account: ACCOUNT },
    secrets: SECRETS,
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'secrets.get': () => {
        throw hostError('unavailable', 'The key store is locked.')
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('account.connect', { address: 'acme', secret: 'tkn.other' }), /locked/)
  assert.deepEqual(host.data().secrets, SECRETS)
  assert.deepEqual(host.data().storage.account, ACCOUNT)
})

test('saved access without its user is not used', async () => {
  const api = fakeTeamwork({})
  restore = api.restore
  const secrets = { [`access:${ORIGIN}`]: JSON.stringify({ secret: 'key123', authKind: 'apikey' }) }
  const worker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets }) })
  await assert.rejects(worker.request('tasks.list', { filter: 'all', assignee: 'me', search: '', projectId: null, page: 1 }), /another Teamwork user/)
  assert.deepEqual(api.calls, [])
})

test('a refused access marks the account for reconnecting', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/tasks.json': () => ({ status: 401 }) })
  restore = api.restore
  const host = mockHost({ storage: { account: ACCOUNT }, secrets: SECRETS, results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('tasks.list', { filter: 'all', assignee: 'me', search: '', projectId: null, page: 1 }), /Connect again/)
  assert.equal(host.data().storage.needsReconnect, true)
  assert.equal(worker.posts.at(-1)?.event, 'account.changed')
})

test('access that is gone after a restart without a key store marks the account for reconnecting', async () => {
  const host = mockHost({ storage: { account: ACCOUNT }, results: { 'secrets.protection': { status: 'unavailable' } } })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('tasks.list', { filter: 'all', assignee: 'me', search: '', projectId: null, page: 1 }), /is gone/)
  assert.equal(host.data().storage.needsReconnect, true)
})

test('lists my tasks with the quick filter', async () => {
  const api = fakeTeamwork({
    'GET /projects/api/v3/tasks.json': () => ({ json: { tasks: [{ id: 1, name: 'A', tasklistId: 10 }], meta: { page: { hasMore: false } }, included: {} } }),
    'GET /projects/api/v3/comments.json': () => ({
      json: { comments: [{ id: 5, objectId: 1, meta: { isRead: true } }, { id: 6, objectId: 1, meta: { isRead: false } }], meta: { page: { hasMore: false } } }
    })
  })
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets: SECRETS }) })
  const page = await worker.request('tasks.list', { filter: 'overdue', assignee: 'meAndUnassigned', search: ' login ', projectId: null, page: 1 })
  assert.deepEqual(page.tasks.map((task) => task.name), ['A'])
  assert.deepEqual(page.tasks[0].commentStats, { total: 2, unread: 1 })
  const taskCalls = api.calls.filter((call) => call.path.endsWith('/tasks.json'))
  assert.equal(taskCalls.length, 2, 'assigned and followed are two queries')
  const query = taskCalls[0].query
  assert.equal(query.get('responsiblePartyIds'), '7,0')
  assert.equal(taskCalls[1].query.get('followedByUserIds'), '7')
  assert.equal(query.get('taskFilter'), 'overdue')
  assert.equal(query.get('searchTerm'), 'login')
  assert.equal(taskCalls[0].auth, `Basic ${btoa('key123:x')}`)
})

test('the detail shows comments oldest first; only the ones the panel shows get marked read', async () => {
  const api = fakeTeamwork({
    'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(1) }),
    'GET /projects/api/v3/workflows/5/stages.json': stages,
    'GET /projects/api/v3/comments.json': () => ({
      json: {
        comments: [
          { id: 9, objectId: 42, body: 'Second', contentType: 'TEXT', postedByUserId: 8, postedDateTime: '2026-12-05T10:00:00Z', meta: { isRead: false } },
          { id: 8, objectId: 42, htmlBody: '<p>First</p>', contentType: 'HTML', postedByUserId: 7, postedDateTime: '2026-12-04T10:00:00Z', meta: { isRead: true } }
        ],
        meta: { page: { hasMore: true } },
        included: { users: { 7: { id: 7, firstName: 'Jan', lastName: 'Novak' }, 8: { id: 8, firstName: 'Eva', lastName: 'Mala' } } }
      }
    }),
    'PUT /comments/9/markread.json': () => ({ json: { STATUS: 'OK' } }),
    'PUT /comments/10/markread.json': () => ({ status: 403 })
  })
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets: SECRETS }) })
  const task = await worker.request('tasks.get', { id: 42 })
  assert.deepEqual(
    task.comments?.map((comment) => [comment.author, comment.text, comment.unread]),
    [
      ['Jan Novak', 'First', false],
      ['Eva Mala', 'Second', true]
    ]
  )
  assert.equal(task.moreComments, true)
  assert.equal(api.calls.filter((call) => call.method === 'PUT').length, 0, 'only what the panel shows is marked read')
  const { marked } = await worker.request('comments.markRead', { account: ACCOUNT, ids: [9, 10] })
  assert.deepEqual(marked, [9], 'a refused comment is not reported as read')
  assert.deepEqual(
    api.calls.filter((call) => call.method === 'PUT').map((call) => call.path),
    ['/comments/9/markread.json', '/comments/10/markread.json']
  )
})

test('a workspace on an SSH host Orca cannot reach is not taken for removed', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(1) }), 'GET /projects/api/v3/workflows/5/stages.json': stages })
  restore = api.restore
  const link = { taskId: 42, taskName: 'Fix login', url: `${ORIGIN}/app/tasks/42`, workspaceId: 'w-ssh', projectId: 'p-ssh', hostId: 'ssh:box', agent: 'codex', createdAt: 1 }
  const host = mockHost({
    storage: { account: ACCOUNT, [`links:${ORIGIN}:7`]: [link] },
    secrets: SECRETS,
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'project.list': { projects: [{ id: 'p1', name: 'web-app', kind: 'git', hostId: 'local', path: '/x' }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  const start = { account: ACCOUNT, taskId: 42, projectId: 'p1', hostId: 'local', agent: 'codex', moveToStageId: null, name: 'x', skipSetup: false }
  await assert.rejects(worker.request('start.run', { ...start, projectId: 'p-ssh', hostId: 'ssh:box' }), /cannot reach/)
  assert.equal(host.callsOf('workspace.create').length, 0, 'no second workspace')
  assert.deepEqual(host.data().storage[`links:${ORIGIN}:7`], [link], 'the link to the original stays')
  host.respond('workspace.list', { workspaces: [], truncated: true })
  host.respond('workspace.open', () => {
    throw hostError('unavailable', 'The host is not connected.')
  })
  await assert.rejects(worker.request('start.run', { ...start, projectId: 'p-ssh', hostId: 'ssh:box' }), /not connected/)
  assert.equal(host.callsOf('workspace.create').length, 0, 'a partial list and a failed open prove nothing either')
  host.respond('workspace.open', () => {
    throw hostError('action_failed', 'No such workspace.')
  })
  host.respond('workspace.create', { workspaceId: 'w2', terminalId: 't2' })
  host.respond('project.list', { projects: [{ id: 'p-ssh', name: 'remote', kind: 'git', hostId: 'ssh:box', path: '/r' }], truncated: false })
  await worker.request('start.run', { ...start, projectId: 'p-ssh', hostId: 'ssh:box' })
  assert.equal(host.callsOf('workspace.create').length, 1, 'Orca refusing to open it on a reachable host means it is gone')
  host.respond('workspace.list', { workspaces: [], truncated: false })
  host.respond('project.list', { projects: [{ id: 'p1', name: 'web-app', kind: 'git', hostId: 'local', path: '/x' }], truncated: false })
  await worker.request('start.run', start)
  assert.equal(host.callsOf('workspace.create').length, 2, 'another project the person picked starts even with the host out of reach')
})

test('a workspace whose link could not be saved is opened by the next Start, not made again', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(1) }), 'GET /projects/api/v3/workflows/5/stages.json': stages })
  restore = api.restore
  const host = mockHost({
    // An older link names a workspace removed since.
    storage: { account: ACCOUNT, [`links:${ORIGIN}:7`]: [{ taskId: 42, taskName: 'Fix login', url: '', workspaceId: 'w-old', projectId: 'p1', hostId: 'local', agent: 'codex', createdAt: 1 }] },
    secrets: SECRETS,
    results: {
      'storage.set': () => {
        throw hostError('too_large', 'The plugin store is full.')
      },
      'workspace.create': { workspaceId: 'w1', terminalId: 't1' },
      'workspace.open': { opened: true },
      'workspace.list': { workspaces: [{ id: 'w1', kind: 'worktree', name: 'x', path: '/x/w', branch: 'x', hostId: 'local' }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  const start = { account: ACCOUNT, taskId: 42, projectId: 'p1', hostId: 'local', agent: 'codex', moveToStageId: null, name: 'x', skipSetup: false }
  const first = await worker.request('start.run', start)
  assert.equal(first.workspaceId, 'w1')
  assert.match(first.warning ?? '', /could not save the link/)
  const again = await worker.request('start.run', start)
  assert.equal(again.workspaceId, 'w1')
  assert.equal(host.callsOf('workspace.create').length, 1)
  const saved: { key: string; value: unknown }[] = []
  host.respond('storage.set', (params: { key: string; value: unknown }) => (saved.push(params), { ok: true }))
  await worker.request('start.run', start)
  assert.deepEqual(saved.map((write) => [write.key, (write.value as { workspaceId: string }[])[0].workspaceId]), [[`links:${ORIGIN}:7`, 'w1']], 'saved once the store takes it')
  assert.equal(worker.posts.at(-1)?.event, 'links.changed')
})

test('a write from a panel that still shows the previous account is refused', async () => {
  const api = fakeTeamwork({ 'POST /tasks/42/comments.json': () => ({ json: { STATUS: 'OK' } }) })
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets: SECRETS }) })
  await assert.rejects(
    worker.request('tasks.comment', { account: { origin: 'https://other.teamwork.com', userId: 7 }, id: 42, body: 'Done' }),
    /Another Teamwork account was connected/
  )
  assert.deepEqual(api.calls, [], 'nothing reaches the newly connected site')
  await worker.request('tasks.comment', { account: ACCOUNT, id: 42, body: 'Done' })
  assert.equal(api.calls.length, 1)
})

test('a stage move Teamwork ignored is reported, not shown as done', async () => {
  let stage = 1
  const api = fakeTeamwork({
    'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(stage) }),
    'GET /projects/api/v3/workflows/5/stages.json': stages,
    'PATCH /projects/api/v3/tasks/42/workflows/5.json': (call) => {
      if ((call.body as { positionAfterTask?: number }).positionAfterTask === -1) stage = (call.body as { stageId: number }).stageId
      return { status: 204 }
    }
  })
  restore = api.restore
  const worker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets: SECRETS }) })
  const moved = await worker.request('tasks.move', { account: ACCOUNT, id: 42, workflowId: 5, stageId: 2 })
  assert.equal(moved.stageName, 'In progress')
  assert.deepEqual(moved.stages.map((s) => s.name), ['To do', 'In progress'])

  const ignoring = fakeTeamwork({
    'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(2) }),
    'GET /projects/api/v3/workflows/5/stages.json': stages,
    'PATCH /projects/api/v3/tasks/42/workflows/5.json': () => ({ status: 204 })
  })
  restore = () => (ignoring.restore(), api.restore())
  await assert.rejects(worker.request('tasks.move', { account: ACCOUNT, id: 42, workflowId: 5, stageId: 1 }), /did not move/)
})

test('start creates the workspace with the task prompt, links it and moves the task', async () => {
  let stage = 1
  const api = fakeTeamwork({
    'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(stage) }),
    'GET /projects/api/v3/workflows/5/stages.json': stages,
    'PATCH /projects/api/v3/tasks/42/workflows/5.json': (call) => ((stage = (call.body as { stageId: number }).stageId), { status: 204 })
  })
  restore = api.restore
  const host = mockHost({
    storage: { account: ACCOUNT },
    secrets: SECRETS,
    settings: { defaultAgent: '', moveOnStart: true, commentOnStart: false, notifyWhenWaiting: true, includeSubtasks: false, workspaceName: '' },
    results: {
      'project.list': { projects: [{ id: 'p1', name: 'web-app', kind: 'git', hostId: 'local', path: '/x' }], truncated: false },
      'workspace.create': { workspaceId: 'w1', terminalId: 't1' },
      'workspace.open': { opened: true },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'tw-42-fix-login', path: '/x/w', branch: 'tw-42-fix-login', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 5 } }],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })

  const options = await worker.request('start.options', { taskId: 42 })
  assert.equal(options.projectId, 'p1', 'matched by name')
  assert.equal(options.agent, 'claude')
  assert.equal(options.moveToStageId, 2)
  assert.equal(options.name, 'tw-42-fix-login', 'default pattern')

  const result = await worker.request('start.run', { account: ACCOUNT, taskId: 42, projectId: 'p1', hostId: 'local', agent: 'codex', moveToStageId: 2, name: 'tw-42-fix-login', skipSetup: false })
  assert.deepEqual(result, { workspaceId: 'w1', warning: null })
  const create = host.callsOf('workspace.create')[0] as { name: string; agent: string; prompt: string }
  assert.equal(create.name, 'tw-42-fix-login')
  assert.equal(create.agent, 'codex')
  assert.ok(create.prompt.includes('Teamwork task #42: Fix login'))
  assert.equal(stage, 2)

  const links = await worker.request('links.list')
  assert.deepEqual(
    links.map((link) => [link.taskId, link.state, link.workspaceName]),
    [[42, 'working', 'tw-42-fix-login']]
  )
  const again = await worker.request('start.run', { account: ACCOUNT, taskId: 42, projectId: 'p1', hostId: 'local', agent: 'codex', moveToStageId: null, name: 'x', skipSetup: false })
  assert.match(again.warning ?? '', /already has a workspace/)
  assert.equal(host.callsOf('workspace.create').length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('the Start form picks the Orca project the person is in, before the remembered one', async () => {
  const api = fakeTeamwork({
    'GET /projects/api/v3/tasks/42.json': () => ({ json: taskPayload(1) }),
    'GET /projects/api/v3/workflows/5/stages.json': stages
  })
  restore = api.restore
  const host = mockHost({
    storage: { account: ACCOUNT, [`projectMap:${ORIGIN}:7`]: { 3: 'p1' } },
    secrets: SECRETS,
    results: {
      'project.list': {
        projects: [
          { id: 'p1', name: 'web-app', kind: 'git', hostId: 'local', path: '/a' },
          { id: 'p2', name: 'other', kind: 'git', hostId: 'local', path: '/b' }
        ],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w9', branch: 'main', displayName: 'other', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'w9', kind: 'worktree', name: 'other', projectId: 'repo:p2', path: '/b', branch: 'main', hostId: 'local' }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.equal((await worker.request('start.options', { taskId: 42 })).projectId, 'p2')
})

test('notifies once when the agent of a linked task needs the person', async () => {
  const host = mockHost({
    storage: {
      account: ACCOUNT,
      [`links:${ORIGIN}:7`]: [{ taskId: 42, taskName: 'Fix login', url: '', workspaceId: 'w1', projectId: 'p1', hostId: null, agent: 'claude', createdAt: 1 }]
    },
    settings: { notifyWhenWaiting: true }
  })
  const worker = await mountWorker(main, { host })
  const event = { workspaceId: 'w1', workspaceListId: 'w1', paneKey: 'p', state: 'waiting', receivedAt: 1 } as const
  await worker.emit('agent.status.changed', event)
  await worker.emit('agent.status.changed', event)
  await worker.emit('agent.status.changed', { ...event, workspaceId: 'other', workspaceListId: 'other' })
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('shows the MCP configuration only for a token', async () => {
  const tokenHost = mockHost({
    storage: { account: { ...ACCOUNT, authKind: 'token' } },
    secrets: { [`access:${ORIGIN}`]: JSON.stringify({ secret: 'tkn.abc', authKind: 'token', userId: 7 }) }
  })
  const worker = await mountWorker(main, { host: tokenHost })
  const answer = await worker.request('mcp.config')
  assert.deepEqual(JSON.parse(answer.config ?? '{}'), { mcpServers: { 'teamwork-acme': { url: 'https://mcp.ai.teamwork.com', headers: { Authorization: 'Bearer tkn.abc' } } } })

  const keyWorker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets: SECRETS }) })
  assert.deepEqual(await keyWorker.request('mcp.config'), { authKind: 'apikey', config: null })
})

test('two Starts at once keep both links, also when an agent fails after its workspace exists', async () => {
  const payload = (id: number) => ({ ...taskPayload(1), task: { ...taskPayload(1).task, id, workflowStages: [] } })
  const api = fakeTeamwork({
    'GET /projects/api/v3/tasks/42.json': () => ({ json: payload(42) }),
    'GET /projects/api/v3/tasks/43.json': () => ({ json: payload(43) })
  })
  restore = api.restore
  const row = (id: string) => ({ id, kind: 'worktree', name: id, path: `/x/${id}`, branch: id, hostId: 'local' })
  const host = mockHost({
    storage: { account: ACCOUNT },
    secrets: SECRETS,
    results: {
      'workspace.create': async ({ name }: { name: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (name === 'b') throw hostError('failed', 'The agent did not start in workspace w2.')
        return { workspaceId: 'w1' }
      },
      'workspace.list': { workspaces: [row('w1'), row('w2')], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  const start = (taskId: number, name: string, skipSetup: boolean) => worker.request('start.run', { account: ACCOUNT, taskId, projectId: 'p1', hostId: 'local', agent: 'codex', moveToStageId: null, name, skipSetup })
  const [first, second] = await Promise.all([start(42, 'a', true), start(43, 'b', false)])
  assert.deepEqual(first, { workspaceId: 'w1', warning: null })
  assert.equal(second.workspaceId, 'w2')
  assert.match(second.warning ?? '', /agent did not start/)
  assert.deepEqual(host.callsOf('workspace.create').map((params) => (params as { setup?: string }).setup), ['skip', undefined])
  const stored = host.data().storage[`links:${ORIGIN}:7`] as { taskId: number; workspaceId: string }[]
  assert.deepEqual(stored.map((link) => [link.taskId, link.workspaceId]).sort(), [[42, 'w1'], [43, 'w2']])
})

test('access saved for another user of the same site is not used', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/tasks.json': () => ({ json: { tasks: [] } }) })
  restore = api.restore
  const secrets = { [`access:${ORIGIN}`]: JSON.stringify({ secret: 'key123', authKind: 'apikey', userId: 8 }) }
  const worker = await mountWorker(main, { host: mockHost({ storage: { account: ACCOUNT }, secrets, results: { 'secrets.protection': { status: 'os-keyring' } } }) })
  await assert.rejects(worker.request('tasks.list', { filter: 'all', assignee: 'me', search: '', projectId: null, page: 1 }), /another Teamwork user/)
  assert.equal(api.calls.length, 0)
})

test('a cancelled read does not sit out a rate-limit wait', async () => {
  const api = fakeTeamwork({ 'GET /projects/api/v3/tasks.json': () => ({ status: 429 }) })
  restore = api.restore
  const begun = Date.now()
  await assert.rejects(call({ origin: ORIGIN, secret: 'key123', authKind: 'apikey' }, '/projects/api/v3/tasks.json', { signal: AbortSignal.timeout(50) }))
  assert.ok(Date.now() - begun < 2_000, 'without a reset header Teamwork would be waited for 5 s')
})

test('disconnect fails and keeps the account when the saved access cannot be deleted', async () => {
  const host = mockHost({
    storage: { account: ACCOUNT },
    secrets: SECRETS,
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'secrets.delete': () => {
        throw hostError('failed', 'The key store refused.')
      }
    }
  })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('account.disconnect'))
  assert.deepEqual(host.data().storage.account, ACCOUNT)
})
