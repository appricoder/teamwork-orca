// The connected Teamwork account. The access (API key or token) lives only in the plugin's
// encrypted secrets, or in this worker's memory when the OS has no key store; everything else
// the plugin keeps is scoped to `origin + userId`, so a second account never sees the first one's data.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Account, AccountState, AuthKind } from './protocol.ts'
import { type Access, call, normalizeOrigin, TeamworkError } from './teamwork.ts'

const ACCOUNT = 'account'
const NEEDS_RECONNECT = 'needsReconnect'
const secretKey = (origin: string) => `access:${origin}`

type Me = { person: { id: number; firstName?: string; lastName?: string } }

let memoryAccess: (Access & { userId: number }) | null = null

export function scopeKey(account: Account, name: string): string {
  return `${name}:${account.origin}:${account.userId}`
}

async function protection(orca: OrcaWorkerApi): Promise<AccountState['protection']> {
  try {
    return (await orca.host.call('secrets.protection')).status
  } catch {
    return 'unavailable'
  }
}

export async function savedAccount(orca: OrcaWorkerApi): Promise<Account | null> {
  return (await orca.storage.get(ACCOUNT)) as Account | null
}

export async function accountState(orca: OrcaWorkerApi): Promise<AccountState> {
  const account = await savedAccount(orca)
  return {
    account,
    needsReconnect: account !== null && (await orca.storage.get(NEEDS_RECONNECT)) === true,
    protection: await protection(orca)
  }
}

let accountChanges: Promise<unknown> = Promise.resolve()

/** One at a time: two panels connecting or disconnecting at once could pair an account with another's access. */
function oneAtATime<T>(change: () => Promise<T>): Promise<T> {
  const next = accountChanges.then(change)
  accountChanges = next.catch(() => undefined)
  return next
}

export function connect(orca: OrcaWorkerApi, address: string, secretInput: string): Promise<AccountState> {
  return oneAtATime(() => connectNow(orca, address, secretInput))
}

async function connectNow(orca: OrcaWorkerApi, address: string, secretInput: string): Promise<AccountState> {
  const origin = normalizeOrigin(address)
  if (!origin) throw new Error('Enter your Teamwork address, for example yourcompany.teamwork.com.')
  const secret = secretInput.trim()
  // Also catches typographic quotes and other characters an HTTP header cannot carry.
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new Error('Paste the API key or token as Teamwork shows it, without spaces or special characters.')

  // Tokens from Teamwork's sign-in start with "tkn."; anything else is tried as an API key first.
  const kinds: AuthKind[] = secret.startsWith('tkn.') ? ['token', 'apikey'] : ['apikey', 'token']
  let me: Me | null = null
  let authKind: AuthKind = kinds[0]
  for (const kind of kinds) {
    try {
      me = await call<Me>({ origin, secret, authKind: kind }, '/projects/api/v3/me.json')
      authKind = kind
      break
    } catch (error) {
      if (!(error instanceof TeamworkError && error.kind === 'unauthorized')) throw error
    }
  }
  if (!me?.person?.id) throw new Error(`Teamwork at ${new URL(origin).host} did not accept this API key or token.`)

  const account: Account = {
    origin,
    userId: me.person.id,
    name: [me.person.firstName, me.person.lastName].filter(Boolean).join(' ') || `User ${me.person.id}`,
    authKind
  }
  const previous = await savedAccount(orca)
  const keyring = (await protection(orca)) === 'os-keyring'
  // The saved account may use the access stored for this site: a failed save of the new account puts it back.
  // A failed read fails the connect before anything is overwritten.
  const replaced = keyring ? await orca.secrets.get(secretKey(origin)) : null
  if (keyring) {
    await orca.secrets.set(secretKey(origin), JSON.stringify({ secret, authKind, userId: account.userId }))
  } else {
    // An older access to this site must not come back after the worker restarts.
    await forgetSecret(orca, origin)
  }
  try {
    await orca.storage.set(ACCOUNT, account)
  } catch (error) {
    if (keyring) await (replaced ? orca.secrets.set(secretKey(origin), replaced) : orca.secrets.delete(secretKey(origin))).catch(() => undefined)
    throw error
  }
  // Only once the account is saved, so a failed save cannot pair the old account with this access.
  memoryAccess = keyring ? null : { origin, secret, authKind, userId: account.userId }
  await orca.storage.delete(NEEDS_RECONNECT)
  // Only after the new access is saved: a failed save keeps the previous account working. The new account
  // works either way, so a failed cleanup of the other site's access does not fail the connect.
  if (previous && previous.origin !== origin) await forgetSecret(orca, previous.origin).catch(() => undefined)
  return accountState(orca)
}

async function forgetSecret(orca: OrcaWorkerApi, origin: string): Promise<void> {
  try {
    await orca.secrets.delete(secretKey(origin))
  } catch (error) {
    // Nothing was stored when the OS has no key store; otherwise the access may still be there.
    if ((await protection(orca)) === 'os-keyring') throw error
  }
}

export function disconnect(orca: OrcaWorkerApi): Promise<AccountState> {
  return oneAtATime(async () => {
    const account = await savedAccount(orca)
    if (account) await forgetSecret(orca, account.origin)
    memoryAccess = null
    await orca.storage.delete(ACCOUNT)
    await orca.storage.delete(NEEDS_RECONNECT)
    return accountState(orca)
  })
}

export class NotConnectedError extends Error {
  constructor() {
    super('Connect to Teamwork first.')
  }
}

export async function currentAccess(orca: OrcaWorkerApi): Promise<{ account: Account; access: Access }> {
  const account = await savedAccount(orca)
  if (!account) throw new NotConnectedError()
  if (memoryAccess?.origin === account.origin && memoryAccess.userId === account.userId) return { account, access: memoryAccess }
  const stored = await orca.secrets.get(secretKey(account.origin)).catch(() => null)
  if (!stored) {
    // Kept only in memory (no key store) and the worker restarted since.
    throw new TeamworkError('The saved access is gone. Connect again.', 'unauthorized')
  }
  let saved: { secret: string; authKind: AuthKind; userId: number }
  try {
    saved = JSON.parse(stored)
  } catch {
    throw new TeamworkError('The saved access cannot be read. Connect again.', 'unauthorized')
  }
  if (saved.userId !== account.userId) {
    throw new TeamworkError('The saved access belongs to another Teamwork user. Connect again.', 'unauthorized')
  }
  return { account, access: { origin: account.origin, secret: saved.secret, authKind: saved.authKind } }
}

/** In the same queue as connect: a connect that saved new access meanwhile is seen, and that access is not marked. */
export function markNeedsReconnect(orca: OrcaWorkerApi, stillCurrent: () => Promise<boolean>): Promise<boolean> {
  return oneAtATime(async () => {
    if (!(await stillCurrent())) return false
    await orca.storage.set(NEEDS_RECONNECT, true)
    return true
  })
}
