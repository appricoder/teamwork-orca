import { assert, test } from 'orca/testing'
import { findNpx, newestFirst, nodeDirs } from './token-tool.ts'

test('finds npx outside the PATH a Dock-started Orca gets, newest nvm Node first', () => {
  assert.deepEqual(['v9.1.0', 'v22.3.0', 'v18.20.4'].sort(newestFirst), ['v22.3.0', 'v18.20.4', 'v9.1.0'])
  const dirs = nodeDirs('/home/nobody', { PATH: '/usr/bin:/bin' })
  assert.deepEqual(dirs.slice(0, 2), ['/usr/bin', '/bin'])
  assert.ok(dirs.includes('/opt/homebrew/bin'))
  assert.equal(findNpx(dirs, (path) => path === '/opt/homebrew/bin/npx' || path === '/usr/local/bin/npx'), '/opt/homebrew/bin/npx')
  assert.equal(findNpx(dirs, () => false), null)
})
