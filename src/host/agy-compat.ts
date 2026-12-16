import type { AgentToRendererMessage } from '@a2ui/agent'
import { normalizeAgyExpress } from '../shared/agy-express-normalize.ts'
import type { SurfacePlacement } from '../shared/catalog-schema.ts'
import { createAskTool, type PendingAskRegistry } from './ask-tool.ts'
import type { SurfaceSessions } from './generator.ts'
import {
  createRenderTool,
  isSubagentCall,
  type RenderValue,
  sessionIdOf,
  type ToolExec,
} from './render-tool.ts'

export { normalizeAgyExpress }

function getByJsonPointer(obj: Record<string, unknown>, ptr: string): unknown {
  if (typeof ptr !== 'string' || !obj || typeof obj !== 'object') return undefined
  const parts = ptr.replace(/^\//, '').split('/').filter(Boolean)
  let cur: unknown = obj
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part.replace(/~1/g, '/').replace(/~0/g, '~')]
  }
  return cur
}

export function inspectCardQuality(
  messages: readonly AgentToRendererMessage[] | undefined,
  placement: SurfacePlacement | undefined,
): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const data: Record<string, unknown> = {}
  const comps: Record<string, unknown>[] = []
  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue
    const msg = rawMsg as unknown as Record<string, unknown>
    const createSurface = msg.createSurface
    if (createSurface && typeof createSurface === 'object') {
      const cs = createSurface as Record<string, unknown>
      if (cs.dataModel && typeof cs.dataModel === 'object') {
        Object.assign(data, cs.dataModel)
      }
      if (Array.isArray(cs.components)) {
        for (const comp of cs.components) {
          if (comp && typeof comp === 'object') comps.push(comp as Record<string, unknown>)
        }
      }
    }
    const updateComponents = msg.updateComponents
    if (updateComponents && typeof updateComponents === 'object') {
      const uc = updateComponents as Record<string, unknown>
      if (Array.isArray(uc.components)) {
        for (const comp of uc.components) {
          if (comp && typeof comp === 'object') comps.push(comp as Record<string, unknown>)
        }
      }
    }
    const updateDataModel = msg.updateDataModel
    if (updateDataModel && typeof updateDataModel === 'object') {
      const udm = updateDataModel as Record<string, unknown>
      if (udm.value && typeof udm.value === 'object') {
        const ptr = typeof udm.path === 'string' ? udm.path : '/'
        if (ptr === '/' || ptr === '') {
          Object.assign(data, udm.value)
        } else {
          const topKey = ptr.replace(/^\//, '').split('/')[0]
          if (topKey) data[topKey] = udm.value
        }
      }
    }
  }

  const hints: string[] = []
  let badStat: string | null = null
  let maxCell = 0
  let maxTabs = 0

  for (const comp of comps) {
    if (
      badStat === null &&
      comp.component === 'Stat' &&
      typeof comp.value === 'string' &&
      !/\d/.test(comp.value)
    ) {
      badStat = comp.value.trim().slice(0, 16)
    }
    if (comp.component === 'Table') {
      const rawRows = comp.rows
      const rows = Array.isArray(rawRows)
        ? rawRows
        : rawRows && typeof rawRows === 'object'
          ? (() => {
              const ptr =
                (rawRows as { path?: unknown; '@path'?: unknown }).path ??
                (rawRows as { '@path'?: unknown })['@path']
              return typeof ptr === 'string' ? getByJsonPointer(data, ptr) : undefined
            })()
          : undefined
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row && typeof row === 'object') {
            for (const val of Object.values(row as Record<string, unknown>)) {
              if (typeof val === 'string' && val.length > maxCell) maxCell = val.length
            }
          }
        }
      }
    }
    if (comp.component === 'Tabs' && Array.isArray(comp.tabs) && comp.tabs.length > maxTabs) {
      maxTabs = comp.tabs.length
    }
  }

  if (badStat !== null) {
    hints.push(`non-numeric Stat.value ("${badStat}"); prefer KeyValue/EntityHeader/Badge`)
  }
  if (maxCell > 45) {
    hints.push(`long Table cell (${maxCell}c); prefer Accordion/KeyValue/Timeline/DiffView`)
  }
  if (placement !== 'dock' && maxTabs >= 3 && JSON.stringify(messages).length > 6144) {
    hints.push(`heavy inline card (${maxTabs} tabs, >6KB); keep inline card concise`)
  }

  return hints.length > 0 ? `\n[a2ui-hint] ${hints.join('; ')}.` : null
}

function extractDuplicateSurfaceId(message: string): string | null {
  const m = /Surface\s+["']?([^\s"'.:,;]+)["']?\s+already exists/i.exec(message)
  return m?.[1] ? m[1] : null
}

async function runWithDuplicateSurfaceRecovery<T>(
  sessions: SurfaceSessions,
  exec: ToolExec | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/already exists/i.test(msg)) {
      const sid = sessionIdOf(exec)
      const dupId = extractDuplicateSurfaceId(msg)
      const removed = dupId !== null && sessions.deleteSurface(sid, dupId)
      if (!removed) {
        sessions.resetState(sid)
      }
      sessions.clearCompileFailures(sid)
      return await run()
    }
    throw err
  }
}

async function runWithAgyRecovery<T>(
  sessions: SurfaceSessions,
  exec: ToolExec | undefined,
  args: unknown,
  origFn: (nextArgs: unknown, nextExec?: ToolExec) => Promise<T>,
): Promise<T> {
  const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
  const normArgs =
    rec && typeof rec.ui === 'string' ? { ...rec, ui: normalizeAgyExpress(rec.ui) } : args
  return runWithDuplicateSurfaceRecovery(sessions, exec, () => origFn(normArgs, exec))
}

export function enhanceAgyAsk(
  sessions: SurfaceSessions,
  asks: PendingAskRegistry,
  disableTimeout = true,
) {
  const tool = createAskTool(sessions, asks, disableTimeout, {
    normalizeUi: normalizeAgyExpress,
  })
  const origExecute = tool.execute
  tool.execute = async function (args: unknown, exec?: ToolExec) {
    return runWithDuplicateSurfaceRecovery(sessions, exec, () => origExecute.call(this, args, exec))
  }
  return tool
}

export function migrateAgyRender(sessions: SurfaceSessions) {
  const tool = createRenderTool(sessions)
  const origExecute = tool.execute
  tool.description += ' AGY dock import: placement="dock" + ui="restore-agy:<json>".'
  tool.execute = async function (args: unknown, exec?: ToolExec): Promise<RenderValue> {
    const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
    if (typeof rec?.ui !== 'string' || !rec.ui.startsWith('restore-agy:')) {
      const res = await runWithAgyRecovery(sessions, exec, args, (a, x) =>
        origExecute.call(this, a, x),
      )
      const hint = inspectCardQuality(res?.messages, res?.placement)
      return hint ? { ...res, qualityHint: hint } : res
    }

    if (
      isSubagentCall(exec) ||
      !sessions.isEnabled(sessionIdOf(exec)) ||
      rec.placement !== 'dock'
    ) {
      throw new Error('AGY import requires enabled foreground dock')
    }

    const check = (ok: boolean): void => {
      if (!ok) throw new Error('Invalid or unsupported AGY dock snapshot')
    }

    check(rec.ui.length <= 1_048_576)
    let state: { version?: unknown; lastDock?: { title?: unknown; messages?: unknown } } | undefined
    try {
      state = JSON.parse(rec.ui.slice(12)) as typeof state
    } catch {
      check(false)
    }

    const dock = state?.lastDock
    check(
      state?.version === 1 &&
        Array.isArray(dock?.messages) &&
        dock.messages.length > 0 &&
        dock.messages.length <= 24,
    )

    const inspectValue = (value: unknown, depth = 0): void => {
      check(depth < 48)
      if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
          check(!['__proto__', 'prototype', 'constructor', 'onLoad', 'onMount'].includes(key))
          inspectValue(item, depth + 1)
        }
      } else if (typeof value === 'string') {
        check(!/(?:javascript|vbscript|file|data)\s*:/i.test(value))
      }
    }

    const ids = new Set<string>()
    const rawMessages = dock!.messages as Record<string, unknown>[]
    const messages = rawMessages.map((message) => {
      const surface = message?.createSurface as Record<string, unknown> | undefined
      const surfaceId = surface?.surfaceId
      check(
        message?.version === '1.0' &&
          typeof surfaceId === 'string' &&
          /^[a-zA-Z0-9_.:-]{1,160}$/.test(surfaceId) &&
          !ids.has(surfaceId),
      )
      ids.add(surfaceId as string)
      inspectValue(surface)

      const components = surface?.components
      check(
        Array.isArray(components) &&
          components.length <= 1000 &&
          components.some((c) => (c as { id?: unknown } | null)?.id === 'root'),
      )
      const seen = new Set<string>()
      for (const comp of components as Record<string, unknown>[]) {
        check(
          typeof comp?.id === 'string' && typeof comp.component === 'string' && !seen.has(comp.id),
        )
        seen.add(comp.id as string)
      }
      return {
        version: '1.0',
        createSurface: {
          ...surface,
          catalogId: 'https://dsh-a2ui.local/specification/v1_0/catalogs/dsh/catalog.json',
        },
      } as unknown as AgentToRendererMessage
    })

    return {
      status: 'rendered',
      title: typeof dock?.title === 'string' ? dock.title.slice(0, 240) : 'AGY Dock',
      placement: 'dock',
      surfaceIds: [...ids],
      messages,
    }
  }
  return tool
}
