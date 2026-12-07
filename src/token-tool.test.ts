import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { findNpx, LOOPBACK_MARKER, newestFirst, nodeDirs, removeStaleToolHomes, toolEnv, toolHome } from './token-tool.ts'

test('finds npx outside the PATH a Dock-started Orca gets, newest nvm Node first', () => {
  assert.deepEqual(['v9.1.0', 'v22.3.0', 'v18.20.4'].sort(newestFirst), ['v22.3.0', 'v18.20.4', 'v9.1.0'])
  const dirs = nodeDirs('/home/nobody', { PATH: '/usr/bin:/bin' })
  assert.deepEqual(dirs.slice(0, 2), ['/usr/bin', '/bin'])
  assert.ok(dirs.includes('/opt/homebrew/bin'))
  assert.equal(findNpx(dirs, (path) => path === '/opt/homebrew/bin/npx' || path === '/usr/local/bin/npx'), '/opt/homebrew/bin/npx')
  assert.equal(findNpx(dirs, () => false), null)
})

/** Runs `script` in a Node that gets the tool's environment and returns what it printed. */
async function inToolEnv(script: string): Promise<string[]> {
  const home = toolHome()
  try {
    const child = spawn(process.execPath, ['-e', script], { env: toolEnv(process.env.PATH ?? '', home), stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout?.on('data', (chunk) => (output += String(chunk)))
    // A server left open keeps the script running: the test then fails instead of waiting forever.
    const timer = setTimeout(() => child.kill(), 10_000)
    await new Promise((resolve) => {
      child.on('exit', resolve)
      child.on('error', resolve)
    })
    clearTimeout(timer)
    return output.trim().split('\n')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

// A server started the way the tool starts its own (port as text, callback). An answer that gets through reports its
// X-Frame-Options. It also starts a program, as the tool starts the browser, and reports what environment that got,
// and reports XDG_CONFIG_HOME before it listens (npx and version manager shims see it) and after (the tool's sign-in).
const PROBE = `
const http = require('node:http')
const childProcess = require('node:child_process')
const { promisify } = require('node:util')
const server = http.createServer()
const xdgBeforeListen = process.env.XDG_CONFIG_HOME ?? null
server.listen('0', () => {
  const signInFolder = process.env.XDG_CONFIG_HOME === process.env.TEAMWORK_ORCA_HOME
  server.on('request', (req, res) => res.end('ok'))
  const { address, port } = server.address()
  const ask = (path, method, headers) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { host: '127.0.0.1:' + port, ...headers } }, (res) => (res.resume(), resolve(res.statusCode === 200 ? res.headers['x-frame-options'] : res.statusCode)))
    req.on('error', () => resolve(0))
    req.end()
  })
  const env = promisify(childProcess.execFile)(process.execPath, ['-e', 'console.log(JSON.stringify([process.env.XDG_CONFIG_HOME ?? null, process.env.NODE_OPTIONS ?? null]))'])
  const cross = { 'sec-fetch-site': 'cross-site' }
  Promise.all([
    ask('/api/auth/status', 'GET', {}),
    ask('/api/auth/status', 'GET', { host: 'attacker.example:' + port }),
    ask('/api/auth/status', 'GET', { ...cross, 'sec-fetch-mode': 'no-cors' }),
    ask('/?code=1', 'GET', { ...cross, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }),
    ask('/?code=1', 'GET', { ...cross, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }),
    ask('/api/proxy/teamwork/x', 'GET', { ...cross, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }),
    ask('/api/auth/logout', 'POST', { origin: 'https://attacker.example' }),
    ask('/api/auth/logout', 'POST', { origin: 'http://127.0.0.1:' + port }),
    env.then(({ stdout }) => JSON.parse(stdout))
  ]).then(([own, rebinding, otherSite, signInRedirect, framed, otherPage, oldBrowserOtherSite, oldBrowserOwnPage, env]) => {
    console.log(JSON.stringify({ address, xdgBeforeListen, signInFolder, own, rebinding, otherSite, signInRedirect, framed, otherPage, oldBrowserOtherSite, oldBrowserOwnPage, env }))
    server.close()
  })
})`

test('the token tool listens only on this computer, refuses other host names and other sites, and its programs get the own environment', async () => {
  const [marker, report] = await inToolEnv(PROBE)
  assert.equal(marker, LOOPBACK_MARKER)
  assert.deepEqual(JSON.parse(report), {
    address: '127.0.0.1',
    xdgBeforeListen: process.env.XDG_CONFIG_HOME ?? null,
    signInFolder: process.platform !== 'win32',
    own: 'DENY',
    rebinding: 403,
    otherSite: 403,
    signInRedirect: 'DENY',
    framed: 403,
    otherPage: 403,
    oldBrowserOtherSite: 403,
    oldBrowserOwnPage: 'DENY',
    env: [process.env.XDG_CONFIG_HOME ?? null, process.env.NODE_OPTIONS ?? null]
  })
})

test('the token tool is closed without the marker when it listens somewhere the plugin cannot keep to this computer', async () => {
  const lines = await inToolEnv(`
const server = require('node:http').createServer()
server.listen(() => setTimeout(() => console.log(JSON.stringify({ listening: server.listening })), 50))`)
  assert.deepEqual(lines, ['{"listening":false}'])
})

test('cleans up only old token tool folders that are private to this person', () => {
  // Windows has no permission bits or uid, and its temp folder is per person.
  if (process.platform === 'win32') return
  const temp = mkdtempSync(join(tmpdir(), 'teamwork-orca-test-'))
  try {
    const folder = (name: string, mode: number) => {
      const path = join(temp, name)
      mkdirSync(path)
      chmodSync(path, mode)
      return path
    }
    folder('teamwork-orca-token-fresh', 0o700)
    removeStaleToolHomes(temp)
    assert.ok(existsSync(join(temp, 'teamwork-orca-token-fresh')), 'a start in another Orca may still be downloading the tool')
    folder('teamwork-orca-token-shared', 0o755)
    const elsewhere = folder('elsewhere', 0o700)
    writeFileSync(join(elsewhere, 'file'), 'kept')
    symlinkSync(elsewhere, join(temp, 'teamwork-orca-token-link'))
    removeStaleToolHomes(temp, Date.now() + 24 * 60 * 60_000)
    assert.deepEqual(readdirSync(temp).sort(), ['elsewhere', 'teamwork-orca-token-link', 'teamwork-orca-token-shared'])
    assert.ok(existsSync(join(elsewhere, 'file')))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
