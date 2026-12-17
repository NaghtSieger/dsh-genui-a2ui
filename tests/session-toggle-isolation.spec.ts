import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHostSwitchSyncClient, isRemoteSessionId } from '../src/client/shell/switch-sync.ts'
import {
  getA2uiEnabled,
  pinKnownA2uiSessions,
  resetPersistenceForTests,
  setA2uiEnabled,
} from '../src/client/persistence.ts'
import { A2UI_TOGGLE_RPC_PATH, apply } from '../src/index.ts'

function createMockHostCtx() {
  const commands = new Map<
    string,
    (inv: {
      agent?: { id?: string; session?: { id?: string; header?: Record<string, unknown> } }
      rawInput: string
    }) => {
      kind: string
      text?: string
    }
  >()
  const fetchRoutes = new Map<string, (req: Request) => Promise<Response>>()
  const agentsMap = new Map<
    string,
    { id: string; session: { id: string; header: Record<string, unknown> } }
  >()
  const persistedHeaders = new Map<string, Record<string, unknown>>()
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const services: Record<string, unknown> = {
    tools: { register: () => () => {} },
    skills: { register: () => () => {} },
    commands: {
      register: (def: { name: string; handler: never }) => {
        commands.set(def.name, def.handler)
        return () => {
          commands.delete(def.name)
        }
      },
    },
    agents: {
      get: (id: string) => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    sessions: {
      get: (id: string) => agentsMap.get(id)?.session,
      list: () => [...agentsMap.values()].map((a) => a.session),
    },
    sessionPersistence: {
      stat: async (id: string) => {
        const header = persistedHeaders.get(id)
        return header ? { header } : undefined
      },
    },
    connection: {
      fetch: {
        register: (route: { path: string; fetch: (req: Request) => Promise<Response> }) => {
          fetchRoutes.set(route.path, route.fetch)
          return () => {
            fetchRoutes.delete(route.path)
          }
        },
      },
    },
  }

  const ctx = {
    get(key: string) {
      return services[key]
    },
    inject(deps: string[], fn: (inner: unknown) => void) {
      if (deps.every((d) => services[d] !== undefined)) {
        fn({
          ...services,
          effect: (cb: () => () => void) => cb(),
        })
      }
    },
    effect: (cb: () => () => void) => cb(),
    on(event: string, fn: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    emit() {},
  }

  const makeAgent = (id: string, createdAt: number) => {
    const header = { id, createdAt }
    const agent = { id, session: { id, header } }
    agentsMap.set(id, agent)
    persistedHeaders.set(id, header)
    return agent
  }

  const callRpc = async (payload: unknown, envelope = false) => {
    const handler = fetchRoutes.get(A2UI_TOGGLE_RPC_PATH)
    expect(handler).toBeDefined()
    const body = envelope ? { type: 'client-request', rpcId: 'rpc-a2ui-1', payload } : payload
    const res = await handler!(
      new Request(`http://127.0.0.1${A2UI_TOGGLE_RPC_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    return res.json() as Promise<Record<string, unknown>>
  }

  return {
    ctx,
    commands,
    makeAgent,
    registerPersistedHeader: (id: string, header: Record<string, unknown>) => {
      persistedHeaders.set(id, header)
    },
    callRpc,
  }
}

describe('session-scoped A2UI toggle isolation and RPC sync', () => {
  it('updates only the toggled session and future newly created sessions while preserving existing and cold historical sessions across restarts', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dsh-a2ui-session-iso-'))
    const stateFile = join(tmp, 'state.json')
    try {
      const host1 = createMockHostCtx()
      apply(host1.ctx as never, { defaultEnabled: true, stateFile })

      const tOld = Date.now() - 60_000
      host1.registerPersistedHeader('sess-cold', { id: 'sess-cold', createdAt: tOld })
      const liveExisting = host1.makeAgent('sess-existing', tOld + 1000)
      const current = host1.makeAgent('sess-current', tOld + 2000)

      const a2uiCmd = host1.commands.get('a2ui')!
      expect(a2uiCmd({ agent: current, rawInput: 'status' }).text).toContain('已开启')
      expect(a2uiCmd({ agent: current, rawInput: 'off' }).text).toContain('已关闭')

      expect(a2uiCmd({ agent: liveExisting, rawInput: 'status' }).text).toContain('已开启')
      const coldSnap = (await host1.callRpc({ action: 'get', sessionId: 'sess-cold' })) as {
        ok: boolean
        value: { enabled: boolean }
      }
      expect(coldSnap.ok).toBe(true)
      expect(coldSnap.value.enabled).toBe(true)

      await new Promise((r) => setTimeout(r, 10))
      const tNew = Date.now()
      const newAfterOff = host1.makeAgent('sess-new-after-off', tNew)
      expect(a2uiCmd({ agent: newAfterOff, rawInput: 'status' }).text).toContain('已关闭')

      const host2 = createMockHostCtx()
      apply(host2.ctx as never, { defaultEnabled: true, stateFile })
      host2.registerPersistedHeader('sess-cold', { id: 'sess-cold', createdAt: tOld })
      host2.registerPersistedHeader('sess-new-after-off', {
        id: 'sess-new-after-off',
        createdAt: tNew,
      })

      const afterRestartCold = (await host2.callRpc(
        { action: 'get', sessionId: 'sess-cold' },
        true,
      )) as { result: { ok: boolean; value: { enabled: boolean } } }
      const afterRestartExisting = (await host2.callRpc({
        action: 'get',
        sessionId: 'sess-existing',
      })) as { ok: boolean; value: { enabled: boolean } }
      const afterRestartCurrent = (await host2.callRpc({
        action: 'get',
        sessionId: 'sess-current',
      })) as { ok: boolean; value: { enabled: boolean } }
      const afterRestartNew = (await host2.callRpc({
        action: 'get',
        sessionId: 'sess-new-after-off',
      })) as { ok: boolean; value: { enabled: boolean } }

      expect(afterRestartCold.result.ok).toBe(true)
      expect(afterRestartCold.result.value.enabled).toBe(true)
      expect(afterRestartExisting.value.enabled).toBe(true)
      expect(afterRestartCurrent.value.enabled).toBe(false)
      expect(afterRestartNew.value.enabled).toBe(false)

      await new Promise((r) => setTimeout(r, 10))
      const tBrandNew = Date.now()
      host2.makeAgent('sess-brand-new', tBrandNew)
      const brandNewSnap = (await host2.callRpc({
        action: 'get',
        sessionId: 'sess-brand-new',
      })) as { ok: boolean; value: { enabled: boolean } }
      expect(brandNewSnap.value.enabled).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('pins existing client sessions before changing defaultEnabled and falls back to same-origin fetch when RPC allowlist blocks custom endpoint', async () => {
    resetPersistenceForTests()
    setA2uiEnabled(undefined, true, undefined, true)
    pinKnownA2uiSessions(['sess-old-1', 'sess-current'], 'sess-current')
    setA2uiEnabled('sess-current', false, undefined, true)

    expect(getA2uiEnabled('sess-current')).toBe(false)
    expect(getA2uiEnabled('sess-old-1')).toBe(true)
    expect(getA2uiEnabled('sess-brand-new')).toBe(false)

    setA2uiEnabled('sess-visited-explicit', true, undefined, false)
    const manySessions = Array.from({ length: 260 }, (_, idx) => `sess-bulk-${idx}`)
    pinKnownA2uiSessions(manySessions, 'sess-current')
    expect(getA2uiEnabled('sess-visited-explicit')).toBe(true)
    expect(getA2uiEnabled('sess-current')).toBe(false)

    expect(isRemoteSessionId('rh1.bGludXg.s1')).toBe(true)
    expect(isRemoteSessionId('session-local-1')).toBe(false)

    const prevFetch = globalThis.fetch
    let rpcCalls = 0
    let fetchCalls = 0
    const received: Array<{ sessionId: string; enabled: boolean }> = []
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCalls += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as { sessionId: string }
      return new Response(
        JSON.stringify({
          ok: true,
          value: {
            sessionId: body.sessionId,
            enabled: false,
            explicit: true,
            defaultEnabled: false,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const client = createHostSwitchSyncClient(
        () => ({
          rpc: {
            call: async () => {
              rpcCalls += 1
              throw new TypeError('RPC endpoint is not allowlisted: a2ui-session-toggle')
            },
          },
        }),
        (snap) => {
          received.push({ sessionId: snap.sessionId, enabled: snap.enabled })
        },
      )

      client.refresh('rh1.bGludXg.remote-1')
      client.refresh('sess-local-a')
      await new Promise((r) => setTimeout(r, 20))
      client.refresh('sess-local-b')
      await new Promise((r) => setTimeout(r, 20))

      expect(rpcCalls).toBe(1)
      expect(fetchCalls).toBe(2)
      expect(received).toEqual([
        { sessionId: 'sess-local-a', enabled: false },
        { sessionId: 'sess-local-b', enabled: false },
      ])
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
