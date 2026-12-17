export interface HostToggleSnapshot {
  readonly sessionId: string
  readonly enabled: boolean
}

export interface ConnectionRpcLike {
  readonly rpc?: {
    call?(
      channel: string,
      endpoint: string,
      payload: unknown,
    ): Promise<{
      readonly ok?: boolean
      readonly value?: unknown
      readonly error?: { readonly code?: string; readonly message?: string }
    }>
  }
}

const ENDPOINT = 'a2ui-session-toggle'

export function isRemoteSessionId(sessionId: string | undefined): boolean {
  if (!sessionId) return false
  if (sessionId.startsWith('rh1.')) return true
  return (
    Boolean((globalThis as { __DSH_BROWSER_HOST_HUB__?: unknown }).__DSH_BROWSER_HOST_HUB__) &&
    (sessionId.includes('__') || sessionId.includes('@'))
  )
}

function directRpcUrl(): string {
  const raw = (globalThis as { __DSH_BOOT__?: { basePath?: unknown } }).__DSH_BOOT__?.basePath
  let base = typeof raw === 'string' ? raw : ''
  while (base.endsWith('/')) base = base.slice(0, -1)
  return `${base === '/' ? '' : base}/api/${ENDPOINT}`
}

export interface HostSwitchSyncClient {
  refresh(sessionId: string | undefined): void
  set(sessionId: string | undefined, enabled: boolean): Promise<boolean>
  reset(): void
}

export function createHostSwitchSyncClient(
  getConnection: () => ConnectionRpcLike | undefined,
  onSnapshot: (snapshot: HostToggleSnapshot) => void,
): HostSwitchSyncClient {
  const inFlight = new Map<string, Promise<void>>()
  let direct = false

  async function fetchDirect(payload: unknown): Promise<unknown> {
    const res = await globalThis.fetch(directRpcUrl(), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) throw new Error(String(res.status))
    const json = (await res.json()) as {
      type?: unknown
      result?: { ok?: boolean; value?: unknown }
      ok?: boolean
      value?: unknown
    }
    const r = json.type === 'server-response' ? json.result : json
    if (!r?.ok) throw new Error()
    return r.value
  }

  async function request(payload: unknown): Promise<unknown> {
    const call = getConnection()?.rpc?.call
    if (direct || typeof call !== 'function') return fetchDirect(payload)
    try {
      const res = await call('/api', ENDPOINT, payload)
      if (res?.ok) return res.value
      if (/allowlist/i.test(String(res?.error?.message ?? ''))) direct = true
    } catch (err) {
      if (/allowlist/i.test(String(err))) direct = true
    }
    return fetchDirect(payload)
  }

  return {
    refresh(sessionId) {
      if (!sessionId || isRemoteSessionId(sessionId)) return
      if (inFlight.has(sessionId)) return
      inFlight.set(
        sessionId,
        request({ action: 'get', sessionId })
          .then((raw) => {
            const rec = raw as { sessionId?: unknown; enabled?: unknown } | null
            if (typeof rec?.sessionId === 'string' && typeof rec.enabled === 'boolean') {
              onSnapshot({ sessionId: rec.sessionId, enabled: rec.enabled })
            }
          })
          .catch(() => {})
          .finally(() => {
            inFlight.delete(sessionId)
          }),
      )
    },
    async set(sessionId, enabled) {
      if (!sessionId || isRemoteSessionId(sessionId)) return false
      try {
        const rec = (await request({ action: 'set', sessionId, enabled })) as {
          enabled?: unknown
        } | null
        if (typeof rec?.enabled === 'boolean') return true
      } catch {}
      return false
    },
    reset() {
      direct = false
      inFlight.clear()
    },
  }
}
