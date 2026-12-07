// The worker runs in Node, but the plugin has no package.json to pull in @types/node. These are only the
// parts token-tool.ts uses.
declare module 'node:child_process' {
  interface Readable {
    on(event: 'data', listener: (chunk: unknown) => void): this
  }
  interface ChildProcess {
    readonly pid?: number
    readonly exitCode: number | null
    readonly stdout: Readable | null
    readonly stderr: Readable | null
    kill(signal?: string): boolean
    on(event: 'exit', listener: (code: number | null) => void): this
    on(event: 'error', listener: (error: Error & { code?: string }) => void): this
  }
  function spawn(
    command: string,
    args: string[],
    options?: { env?: Record<string, string | undefined>; cwd?: string; shell?: boolean; detached?: boolean; windowsHide?: boolean; stdio?: string[] }
  ): ChildProcess
}

declare module 'node:fs' {
  function existsSync(path: string): boolean
  function readdirSync(path: string): string[]
  function mkdtempSync(prefix: string): string
  function writeFileSync(path: string, data: string): void
  function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  function lstatSync(path: string): { isDirectory(): boolean; uid: number; mode: number; mtimeMs: number }
  function mkdirSync(path: string): void
  function chmodSync(path: string, mode: number): void
  function symlinkSync(target: string, path: string): void
}

declare module 'node:os' {
  function homedir(): string
  function tmpdir(): string
}

declare module 'node:path' {
  const delimiter: string
  function join(...parts: string[]): string
  function dirname(path: string): string
}

declare const process: {
  readonly platform: string
  readonly execPath: string
  getuid?: () => number
  readonly env: Record<string, string | undefined>
  kill(pid: number, signal?: string): boolean
}
