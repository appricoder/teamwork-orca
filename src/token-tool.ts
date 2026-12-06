// Runs Teamwork's official token tool (`npx @teamwork/get-bearer-token`) for a person who has no token
// yet. The tool serves its page on 127.0.0.1:8123 and opens the browser. The token shows up only on that
// page, so the person still pastes it into the panel.
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

/** Fixed by the tool: its OAuth redirect is registered for this port only. */
const TOKEN_TOOL_HOST = '127.0.0.1:8123'
const TOKEN_TOOL_URL = `http://${TOKEN_TOOL_HOST}`
/** Pinned, so a button never runs a version nobody looked at. */
const PACKAGE = '@teamwork/get-bearer-token@1.6.1'
/** The first run downloads the package. */
const START_TIMEOUT_MS = 110_000
const RUN_FOR_MS = 15 * 60_000

const NO_NODE =
  'Get a token needs Node.js 20 or newer, and Orca could not find it on this computer. Install it from nodejs.org, then press Get a token again.'
const PORT_IN_USE =
  'Another program uses port 8123. If it is the token tool you started in a terminal, sign in there. Otherwise stop that program and press Get a token again.'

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
  // npx runs the tool as its own child, so on macOS and Linux it gets a process group that stop kills whole.
  // With a shell, Node passes the command to cmd.exe unquoted, and npx usually sits under C:\Program Files.
  const child = spawn(isWindows ? `"${npx}"` : npx, ['--yes', PACKAGE], {
    env: toolEnv([dirname(npx), ...dirs].join(delimiter)),
    shell: isWindows,
    detached: !isWindows,
    // Not the worker's folder: npx would prefer a package of that name from a node_modules there.
    cwd: homedir(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  running = { child, timer: setTimeout(stopTokenTool, RUN_FOR_MS) }
  child.on('exit', () => {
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
      if (!settled && output.includes(TOKEN_TOOL_HOST)) {
        settled = true
        clearTimeout(deadline)
        resolve()
      }
    }
    child.stdout?.on('data', read)
    child.stderr?.on('data', read)
    child.on('error', (error) => fail(error.code === 'ENOENT' ? NO_NODE : error.message))
    child.on('exit', (code) => fail(output.includes('already in use') ? PORT_IN_USE : `The token tool stopped (exit code ${code}). ${plain(output)}`))
  })
  return { url: TOKEN_TOOL_URL, alreadyRunning: false }
}

/** The tool reads PORT, and its sign-in works only on 8123. Windows spells the path variable `Path`. */
function toolEnv(path: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(process.env)) if (key.toUpperCase() !== 'PATH') env[key] = value
  return { ...env, PATH: path, PORT: '8123' }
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
