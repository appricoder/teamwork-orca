// A stand-in for Teamwork's REST API in tests: routes by "METHOD path" (query ignored) and records
// each call with its auth header and body.
type FakeCall = { method: string; path: string; query: URLSearchParams; auth: string; body: unknown }
export type FakeRoute = (call: FakeCall) => { status?: number; json?: unknown }

export function fakeTeamwork(routes: Record<string, FakeRoute>) {
  const calls: FakeCall[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const call: FakeCall = {
      method: init?.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      auth: new Headers(init?.headers).get('authorization') ?? '',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    }
    calls.push(call)
    const route = routes[`${call.method} ${call.path}`]
    if (!route) return new Response('{}', { status: 404 })
    const answer = route(call)
    const status = answer.status ?? 200
    return new Response(status === 204 ? null : JSON.stringify(answer.json ?? {}), { status })
  }) as typeof fetch
  return { calls, restore: () => void (globalThis.fetch = original) }
}
