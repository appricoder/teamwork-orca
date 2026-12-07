// Runs Teamwork's official token tool (`npx @teamwork/get-bearer-token`) for a person who has no token
// yet. The tool serves its page on 127.0.0.1:8123 and opens the browser. The token shows up only on that
// page, so the person still pastes it into the panel.
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

/** Fixed by the tool: its OAuth redirect is registered for this port only. */
const TOKEN_TOOL_URL = 'http://127.0.0.1:8123'
/**
 * Only this package is pinned: npm takes its dependencies (axios, express, open, dotenv) at the newest version
 * their ranges allow when it first downloads them. Their install scripts do not run, see `toolEnv`.
 */
const PACKAGE = '@teamwork/get-bearer-token@1.6.1'
/** The first run downloads the package. */
const START_TIMEOUT_MS = 110_000
const RUN_FOR_MS = 15 * 60_000

const NO_NODE =
  'Get a token needs Node.js 20 or newer, and Orca could not find it on this computer. Install it from nodejs.org, then press Get a token again.'
const PORT_IN_USE =
  'Another program uses port 8123. If it is the token tool you started in a terminal, sign in there. Otherwise stop that program and press Get a token again.'

/** Printed by the preload once the tool listens on 127.0.0.1: without it the tool is not protected and is stopped. */
export const LOOPBACK_MARKER = 'teamwork-orca: token tool listens on 127.0.0.1 only'
const NOT_PROTECTED =
  'Orca stopped the token tool: it started without the protection that keeps it on this computer. Get the token in a terminal as the README describes.'

/**
 * Loaded into the tool with `--require`. The tool (1.6.1) listens on every network interface, serves its sign-in
 * token at /api/auth/status to anyone and proxies the Teamwork API with it. This keeps it on 127.0.0.1, refuses
 * requests for another host name (a web page using DNS rebinding) and requests other websites make (CSRF). The one
 * exception is a page load of / from another site in a tab, not in a frame: Teamwork's sign-in redirect. The tool
 * has no OAuth state, so a website can still sign it in to another account that way.
 * Once the tool listens it points XDG_CONFIG_HOME at the run's private folder (macOS and Linux), where the tool
 * keeps its sign-in. Not earlier: npx loads the preload too, and version manager shims such as mise read their own
 * configuration from XDG_CONFIG_HOME. Programs the tool starts after that, such as the browser, get the person's
 * own XDG_CONFIG_HOME and NODE_OPTIONS back. The child_process functions are replaced right away, so code that keeps
 * a reference to them early gets them too.
 */
const LOOPBACK_PRELOAD = `'use strict'
const http = require('node:http')
const childProcess = require('node:child_process')
const { promisify } = require('node:util')
const home = process.env.TEAMWORK_ORCA_HOME
const ownEnv = { NODE_OPTIONS: process.env.TEAMWORK_ORCA_NODE_OPTIONS ?? null, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null }

let listening = false

function restored(env) {
  const result = { ...env }
  delete result.TEAMWORK_ORCA_HOME
  delete result.TEAMWORK_ORCA_NODE_OPTIONS
  for (const [key, value] of Object.entries(ownEnv)) {
    if (value === null) delete result[key]
    else result[key] = value
  }
  return result
}

function withOwnEnv(call) {
  return function (...args) {
    if (listening) {
      let at = args.findIndex((arg, index) => index > 0 && arg !== null && typeof arg === 'object' && !Array.isArray(arg))
      if (at === -1) args.splice((at = Array.isArray(args[1]) ? 2 : 1), 0, {})
      args[at] = { ...args[at], env: restored(args[at].env || process.env) }
    }
    return call.apply(this, args)
  }
}

for (const name of ['spawn', 'execFile', 'exec']) {
  const original = childProcess[name]
  const wrapped = withOwnEnv(original)
  // promisify(execFile) resolves to { stdout, stderr } only through this.
  if (original[promisify.custom]) wrapped[promisify.custom] = withOwnEnv(original[promisify.custom])
  childProcess[name] = wrapped
}
require('node:module').syncBuiltinESMExports()

function allowed(req, port) {
  const own = ['127.0.0.1:' + port, 'localhost:' + port]
  if (!own.includes(String(req.headers.host || '').toLowerCase())) return false
  const site = req.headers['sec-fetch-site']
  // Browsers without Fetch Metadata still send Origin with a request another website makes.
  if (site === undefined) return req.headers.origin === undefined || own.some((host) => req.headers.origin === 'http://' + host)
  if (site === 'same-origin' || site === 'none') return true
  return req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document' && req.url.split('?')[0] === '/'
}

const listen = http.Server.prototype.listen
http.Server.prototype.listen = function (...args) {
  listening = true
  if (home && process.platform !== 'win32') process.env.XDG_CONFIG_HOME = home
  // On emit, not on the listeners, so handlers added after listen are covered too.
  const emit = this.emit
  this.emit = function (event, req, res) {
    if (event === 'request') {
      if (!allowed(req, this.address()?.port)) {
        res.statusCode = 403
        res.end()
        return true
      }
      // No page of the tool in another site's frame, also for browsers without Fetch Metadata.
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
    }
    return emit.apply(this, arguments)
  }
  this.once('listening', () => {
    const address = this.address()
    if (address !== null && typeof address === 'object' && address.address !== '127.0.0.1') this.close()
    else process.stdout.write(${JSON.stringify(LOOPBACK_MARKER)} + '\\n')
  })
  const [port] = args
  if (port !== null && typeof port === 'object') args[0] = { ...port, host: '127.0.0.1' }
  else if (/^\\d+$/.test(String(port))) args.splice(1, typeof args[1] === 'string' ? 1 : 0, '127.0.0.1')
  return listen.apply(this, args)
}
`

const isWindows = process.platform === 'win32'
let running: { child: ChildProcess; timer: ReturnType<typeof setTimeout> } | null = null
let starting: Promise<{ url: string; alreadyRunning: boolean }> | null = null

export function newestFirst(a: string, b: string): number {
  const parts = (version: string) => version.replace(/^v/, '').split('.').map(Number)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (y[i] ?? 0) - (x[i] ?? 0)
    if (diff) return diff
  }
  return 0
}

function nvmBins(home: string): string[] {
  const root = join(home, '.nvm', 'versions', 'node')
  try {
    return readdirSync(root)
      .sort(newestFirst)
      .map((version) => join(root, version, 'bin'))
  } catch {
    return []
  }
}

/** Orca started from the Dock or the Start menu does not get a login shell's PATH, so the usual Node install places are searched too. */
export function nodeDirs(home = homedir(), env = process.env): string[] {
  const fromEnv = (env.PATH ?? env.Path ?? '').split(delimiter)
  const usual = isWindows
    ? [join(env.ProgramFiles ?? 'C:\\Program Files', 'nodejs'), join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm'), join(home, 'AppData', 'Local', 'Volta', 'bin')]
    : [
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        join(home, '.volta', 'bin'),
        join(home, '.asdf', 'shims'),
        join(home, '.local', 'share', 'mise', 'shims'),
        join(home, '.local', 'bin'),
        ...nvmBins(home)
      ]
  return [...new Set([...fromEnv, ...usual].filter(Boolean))]
}

export function findNpx(dirs: string[], exists: (path: string) => boolean = existsSync): string | null {
  const name = isWindows ? 'npx.cmd' : 'npx'
  return dirs.map((dir) => join(dir, name)).find(exists) ?? null
}

const plain = (output: string) =>
  output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .trim()
    .split('\n')
    .slice(-3)
    .join(' ')

/** Only the version is read: the same answer carries the tool's own sign-in token. */
async function toolAnswers(): Promise<boolean> {
  try {
    const response = await fetch(`${TOKEN_TOOL_URL}/api/auth/status`, { signal: AbortSignal.timeout(1500) })
    const body = (await response.json()) as { version?: unknown }
    return typeof body.version === 'string'
  } catch {
    return false
  }
}

/** Starts the tool unless it already runs, from here or from a terminal. Resolves once it serves its page. */
export function startTokenTool(): Promise<{ url: string; alreadyRunning: boolean }> {
  // Shared, so a second panel pressing the button meanwhile waits for the same start.
  starting ??= launch().finally(() => (starting = null))
  return starting
}

async function launch(): Promise<{ url: string; alreadyRunning: boolean }> {
  if (running) return { url: TOKEN_TOOL_URL, alreadyRunning: false }
  if (await toolAnswers()) return { url: TOKEN_TOOL_URL, alreadyRunning: true }
  const dirs = nodeDirs()
  const npx = findNpx(dirs)
  if (!npx) throw new Error(NO_NODE)
  removeStaleToolHomes()
  const home = toolHome()
  // npx runs the tool as its own child, so on macOS and Linux it gets a process group that stop kills whole.
  // With a shell, Node passes the command to cmd.exe unquoted, and npx usually sits under C:\Program Files.
  const child = spawn(isWindows ? `"${npx}"` : npx, ['--yes', PACKAGE], {
    env: toolEnv([dirname(npx), ...dirs].join(delimiter), home),
    shell: isWindows,
    detached: !isWindows,
    // Not the worker's folder: npx would prefer a package of that name from a node_modules there.
    cwd: homedir(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  running = { child, timer: setTimeout(stopTokenTool, RUN_FOR_MS) }
  child.on('error', () => removeToolHome(home))
  child.on('exit', () => {
    removeToolHome(home)
    if (running?.child === child) {
      clearTimeout(running.timer)
      running = null
    }
  })
  await new Promise<void>((resolve, reject) => {
    let output = ''
    let settled = false
    // Only this start's own child: after a retry, a late exit of the old one must not stop the new one.
    const fail = (message: string) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      if (running?.child === child) stopTokenTool()
      reject(new Error(message))
    }
    const deadline = setTimeout(() => fail(`The token tool did not start in time. ${plain(output)}`), START_TIMEOUT_MS)
    const read = (chunk: unknown) => {
      output += String(chunk)
      if (settled) return
      if (output.includes(LOOPBACK_MARKER)) {
        settled = true
        clearTimeout(deadline)
        resolve()
      } else if (output.includes(TOKEN_TOOL_URL)) {
        // The tool printed its address, so it listens, but without the preload.
        fail(NOT_PROTECTED)
      }
    }
    child.stdout?.on('data', read)
    child.stderr?.on('data', read)
    child.on('error', (error) => fail(error.code === 'ENOENT' ? NO_NODE : error.message))
    child.on('exit', (code) => fail(output.includes('already in use') ? PORT_IN_USE : `The token tool stopped (exit code ${code}). ${plain(output)}`))
  })
  return { url: TOKEN_TOOL_URL, alreadyRunning: false }
}

const TOOL_HOME_PREFIX = 'teamwork-orca-token-'

/**
 * A folder of this run only, readable by the person alone (mkdtemp makes it 0700). On macOS and Linux the tool
 * keeps its sign-in there instead of a world-readable ~/.config/teamwork-bearer-token/auth.json; Windows keeps
 * AppData per person anyway.
 */
export function toolHome(): string {
  const home = mkdtempSync(join(tmpdir(), TOOL_HOME_PREFIX))
  writeFileSync(join(home, 'loopback.cjs'), LOOPBACK_PRELOAD)
  return home
}

/** No run lasts longer: a younger folder may belong to a start in another Orca that is still downloading the tool. */
const STALE_AFTER_MS = START_TIMEOUT_MS + RUN_FOR_MS

/**
 * Folders of runs that the worker could not clean up, for example because Orca quit while the tool ran. Only the
 * person's own private folders: on Linux /tmp is shared, and in a folder of the same name that another user can
 * write to, they could swap in a symlink while it is being removed and have files elsewhere removed.
 */
export function removeStaleToolHomes(temp = tmpdir(), now = Date.now()): void {
  let names: string[]
  try {
    names = readdirSync(temp)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(TOOL_HOME_PREFIX)) continue
    const path = join(temp, name)
    try {
      const stat = lstatSync(path)
      const own = stat.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid()) && (isWindows || (stat.mode & 0o077) === 0)
      if (own && now - stat.mtimeMs > STALE_AFTER_MS) removeToolHome(path)
    } catch {
      // Gone meanwhile.
    }
  }
}

function removeToolHome(home: string): void {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // Left in the temp folder, still readable by the person alone.
  }
}

/**
 * The tool reads PORT, and its sign-in works only on 8123. Windows spells the path variable `Path`.
 * No install scripts: the tool needs none, and a compromised dependency would otherwise run code on download.
 * NODE_OPTIONS reaches npx and the tool; inside its quotes a backslash escapes, so the path uses forward slashes.
 * TEAMWORK_ORCA_NODE_OPTIONS keeps the person's own NODE_OPTIONS for the programs the tool starts.
 */
export function toolEnv(path: string, home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) if (key.toUpperCase() !== 'PATH') env[key] = value
  const preload = `--require "${join(home, 'loopback.cjs').replace(/\\/g, '/')}"`
  return {
    ...env,
    PATH: path,
    PORT: '8123',
    npm_config_ignore_scripts: 'true',
    NODE_OPTIONS: [preload, env.NODE_OPTIONS].filter(Boolean).join(' '),
    TEAMWORK_ORCA_HOME: home,
    ...(env.NODE_OPTIONS === undefined ? {} : { TEAMWORK_ORCA_NODE_OPTIONS: env.NODE_OPTIONS })
  }
}

export function stopTokenTool(): void {
  if (!running) return
  const { child, timer } = running
  clearTimeout(timer)
  running = null
  if (child.exitCode !== null || !child.pid) return
  try {
    if (isWindows) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    else process.kill(-child.pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
}
