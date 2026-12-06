// `orca plugin check` renders the panel once per scenario. The worker is stubbed with `requests`
// so no scenario reaches Teamwork.
import { defineCheck } from 'orca/testing'
import type { AccountState, LinkView, TaskPage } from './protocol.ts'

const connected: AccountState = { account: { origin: 'https://acme.teamwork.com', userId: 7, name: 'Jan Novak', authKind: 'token' }, needsReconnect: false, protection: 'os-keyring' }
const tasks: TaskPage = {
  tasks: [
    { id: 1, name: 'Add login form validation', url: '', projectId: 3, projectName: 'Web App', tasklistName: 'Sprint', dueDate: '2020-01-01', priority: 'high', stageName: null, assigneeIds: [7], assigneeNames: ['Jan Novak'], assigned: true, commentStats: { total: 3, unread: 1 } },
    { id: 2, name: 'Fix crash when the list is empty', url: '', projectId: 3, projectName: 'Web App', tasklistName: 'Sprint', dueDate: null, priority: null, stageName: 'In progress', assigneeIds: [], assigneeNames: [], assigned: false, commentStats: { total: 2, unread: 0 } }
  ],
  hasMore: true,
  projects: [{ id: 3, name: 'Web App' }, { id: 4, name: 'Mobile' }]
}
const working: LinkView = {
  taskId: 2,
  taskName: 'Fix crash when the list is empty',
  url: '',
  workspaceId: 'w1',
  workspaceName: 'tw-2-fix-crash-when-the-list-is-empty',
  branch: 'tw-2-fix-crash-when-the-list-is-empty',
  agent: 'claude',
  state: 'working',
  lastActivityAt: 1
}

export default defineCheck({
  unavailable: {
    requests: {
      'account.get': () => {
        throw new Error('The plugin worker is not running.')
      }
    }
  },
  disconnected: { requests: { 'account.get': () => ({ account: null, needsReconnect: false, protection: 'os-keyring' }) } },
  reconnect: { requests: { 'account.get': () => ({ ...connected, needsReconnect: true }) } },
  tasks: { requests: { 'account.get': () => connected, 'tasks.list': () => tasks, 'links.list': () => [working] } },
  empty: { requests: { 'account.get': () => connected, 'tasks.list': () => ({ tasks: [], hasMore: false, projects: [] }), 'links.list': () => [] } },
  failing: {
    requests: {
      'account.get': () => connected,
      'tasks.list': () => {
        throw new Error('Cannot reach Teamwork.')
      },
      'links.list': () => []
    }
  }
})
