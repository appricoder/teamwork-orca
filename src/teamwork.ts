// Teamwork REST client for the worker: auth, deadlines, one retry on 429 for reads, and errors
// that never carry the access value.
import type { AuthKind } from './protocol.ts'

export type Access = { origin: string; secret: string; authKind: AuthKind }

export class TeamworkError extends Error {
  constructor(
    message: string,
    readonly kind: 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'network' | 'failed'
  ) {
    super(message)
  }
}

const DEADLINE_MS = 25_000
const MAX_RATE_WAIT_MS = 60_000

function authorization(access: Pick<Access, 'secret' | 'authKind'>): string {
  return access.authKind === 'token'
    ? `Bearer ${access.secret}`
    : `Basic ${btoa(`${access.secret}:x`)}`
}

/** Accepts `acme`, `acme.teamwork.com`, `https://acme.eu.teamwork.com/app/...` or a custom domain. */
export function normalizeOrigin(address: string): string | null {
  let text = address.trim()
  if (!text) return null
  if (/^[a-z0-9-]+$/i.test(text)) text = `${text}.teamwork.com`
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.username || url.password || !url.hostname.includes('.')) return null
  // Credentials go only over HTTPS, whatever the person typed.
  return `https://${url.host.toLowerCase()}`
}

type RequestOptions = { method?: string; body?: unknown; signal?: AbortSignal }

export async function call<T>(access: Access, path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET'
  const deadline = Date.now() + DEADLINE_MS
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.any([AbortSignal.timeout(Math.max(1, deadline - Date.now())), ...(options.signal ? [options.signal] : [])])
    let response: Response
    try {
      response = await fetch(access.origin + path, {
        method,
        signal,
        redirect: 'error',
        headers: {
          authorization: authorization(access),
          accept: 'application/json',
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' })
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw new TeamworkError(timedOut ? 'Teamwork did not answer in time.' : 'Cannot reach Teamwork.', 'network')
    }
    if (response.status === 429) {
      const wait = rateLimitWait(response.headers)
      // Writes are never repeated: the first one may have landed.
      if (method === 'GET' && attempt === 0 && Date.now() + wait < deadline) {
        await sleep(wait, options.signal)
        continue
      }
      throw new TeamworkError('Teamwork is busy (rate limit). Try again in a minute.', 'rate_limited')
    }
    if (!response.ok) throw errorFor(response.status)
    const text = await response.text()
    try {
      return (text ? JSON.parse(text) : {}) as T
    } catch {
      // A sign-in or proxy page instead of the API, for example at a wrong custom domain.
      throw new TeamworkError('Teamwork sent an answer the plugin cannot read. Check the address.', 'failed')
    }
  }
}

/** Rejects as soon as `signal` aborts, so a cancelled read does not sit out a rate-limit wait. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true })
  })
}

function rateLimitWait(headers: Headers): number {
  const reset = Number(headers.get('x-rate-limit-reset'))
  if (!Number.isFinite(reset) || reset <= 0) return 5_000
  // Teamwork sends either seconds until the reset or the reset time in epoch seconds.
  const ms = reset > 1e9 ? reset * 1000 - Date.now() : reset * 1000
  return Math.min(MAX_RATE_WAIT_MS, Math.max(0, ms))
}

function errorFor(status: number): TeamworkError {
  if (status === 401) return new TeamworkError('Teamwork rejected the saved access. Connect again.', 'unauthorized')
  if (status === 403) return new TeamworkError('Your Teamwork account is not allowed to do this.', 'forbidden')
  if (status === 404) return new TeamworkError('Teamwork could not find it. It may have been deleted or moved.', 'not_found')
  return new TeamworkError(`Teamwork answered with an error (HTTP ${status}).`, 'failed')
}
