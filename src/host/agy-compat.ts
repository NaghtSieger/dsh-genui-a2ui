import type { AgentToRendererMessage } from '@a2ui/agent'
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

interface TextEdit {
  readonly start: number
  readonly end: number
  readonly replacement: string
}

interface TextSpan {
  readonly start: number
  readonly end: number
}

interface ObjEntry {
  readonly key: string
  readonly keyStart: number
  readonly keyEnd: number
  readonly valStart: number
  readonly valEnd: number
}

function isIdStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_]/.test(ch)
}

function isIdChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function skipLitOrComment(src: string, idx: number): number {
  const ch = src[idx]
  if (ch === '#' || (ch === '-' && src[idx + 1] === '-') || (ch === '/' && src[idx + 1] === '/')) {
    const nl = src.indexOf('\n', idx + (ch === '#' ? 1 : 2))
    return nl === -1 ? src.length : nl
  }
  if (ch === '/' && src[idx + 1] === '*') {
    const end = src.indexOf('*/', idx + 2)
    return end === -1 ? src.length : end + 2
  }
  if (
    (ch === 'r' || ch === 'R') &&
    src[idx + 1] === '"' &&
    (idx === 0 || !isIdChar(src[idx - 1]))
  ) {
    if (src[idx + 2] === '"' && src[idx + 3] === '"') {
      const end = src.indexOf('"""', idx + 4)
      return end === -1 ? src.length : end + 3
    }
    const end = src.indexOf('"', idx + 2)
    return end === -1 ? src.length : end + 1
  }
  if (ch === '"' && src[idx + 1] === '"' && src[idx + 2] === '"') {
    let cur = idx + 3
    while (cur < src.length) {
      if (src[cur] === '\\') {
        cur += 2
        continue
      }
      if (src[cur] === '"' && src[cur + 1] === '"' && src[cur + 2] === '"') return cur + 3
      cur += 1
    }
    return src.length
  }
  if (ch === '"') {
    let cur = idx + 1
    while (cur < src.length) {
      if (src[cur] === '\\') {
        cur += 2
        continue
      }
      if (src[cur] === '"') return cur + 1
      cur += 1
    }
    return src.length
  }
  return -1
}

function findMatching(src: string, start: number): number {
  const open = src[start]
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : ''
  if (!close) return -1
  let depth = 0
  let cur = start
  while (cur < src.length) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1
      if (depth === 0) return ch === close ? cur : -1
    }
    cur += 1
  }
  return -1
}

function splitTop(src: string, start: number, end: number): TextSpan[] {
  const out: TextSpan[] = []
  let depth = 0
  let segStart = start
  let cur = start
  while (cur < end) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      out.push({ start: segStart, end: cur })
      segStart = cur + 1
    }
    cur += 1
  }
  if (segStart <= end) out.push({ start: segStart, end })
  return out
}

function findTopColon(src: string, start: number, end: number): number {
  let depth = 0
  let cur = start
  while (cur < end) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ':' && depth === 0) {
      return cur
    }
    cur += 1
  }
  return -1
}

function findTopEq(src: string, start: number, end: number): number {
  let depth = 0
  let cur = start
  while (cur < end) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (
      ch === '=' &&
      depth === 0 &&
      src[cur + 1] !== '=' &&
      src[cur - 1] !== '!' &&
      src[cur - 1] !== '<' &&
      src[cur - 1] !== '>'
    ) {
      return cur
    }
    cur += 1
  }
  return -1
}

function skipWs(src: string, start: number, end: number): number {
  let cur = start
  while (cur < end) {
    const ch = src[cur]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      cur += 1
      continue
    }
    if (
      ch === '#' ||
      (ch === '-' && src[cur + 1] === '-') ||
      (ch === '/' && src[cur + 1] === '/') ||
      (ch === '/' && src[cur + 1] === '*')
    ) {
      const skipped = skipLitOrComment(src, cur)
      if (skipped !== -1) {
        cur = Math.min(end, skipped)
        continue
      }
    }
    break
  }
  return cur
}

function readStrLit(
  src: string,
  start: number,
  end: number,
): { litStart: number; litEnd: number } | null {
  const litStart = skipWs(src, start, end)
  if (litStart >= end) return null
  const ch = src[litStart]
  const isRaw = (ch === 'r' || ch === 'R') && src[litStart + 1] === '"'
  if (ch !== '"' && !isRaw) return null
  const litEnd = skipLitOrComment(src, litStart)
  if (litEnd === -1 || litEnd > end || skipWs(src, litEnd, end) !== end) return null
  return { litStart, litEnd }
}

function readObjEntries(src: string, openBrace: number, closeBrace: number): ObjEntry[] {
  const out: ObjEntry[] = []
  const parts = splitTop(src, openBrace + 1, closeBrace)
  for (const part of parts) {
    const colon = findTopColon(src, part.start, part.end)
    if (colon === -1) continue
    const key = src.slice(part.start, colon).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    const keyStart = src.indexOf(key, part.start)
    out.push({
      key,
      keyStart,
      keyEnd: keyStart + key.length,
      valStart: colon + 1,
      valEnd: part.end,
    })
  }
  return out
}

function fixItemsArray(
  src: string,
  openBracket: number,
  closeBracket: number,
  widget: 'Accordion' | 'Tabs',
  edits: TextEdit[],
): void {
  const items = splitTop(src, openBracket + 1, closeBracket)
  for (const item of items) {
    const openBrace = skipWs(src, item.start, item.end)
    if (openBrace >= item.end || src[openBrace] !== '{') continue
    const closeBrace = findMatching(src, openBrace)
    if (closeBrace === -1 || closeBrace > item.end) continue
    const entries = readObjEntries(src, openBrace, closeBrace)
    const keys = new Set(entries.map((entry) => entry.key))
    if (widget === 'Tabs' && !keys.has('title')) {
      const labelEntry = entries.find((entry) => entry.key === 'label')
      if (labelEntry) {
        edits.push({ start: labelEntry.keyStart, end: labelEntry.keyEnd, replacement: 'title' })
      }
    }
    const childEntry = entries.find((entry) => entry.key === 'child')
    if (childEntry) {
      const lit = readStrLit(src, childEntry.valStart, childEntry.valEnd)
      if (lit) {
        edits.push({
          start: lit.litStart,
          end: lit.litEnd,
          replacement: `Text(${src.slice(lit.litStart, lit.litEnd)})`,
        })
      }
      continue
    }
    const aliases = widget === 'Accordion' ? ['content', 'body', 'text'] : ['content', 'body']
    const aliasEntry = entries.find((entry) => aliases.includes(entry.key))
    if (aliasEntry) {
      edits.push({ start: aliasEntry.keyStart, end: aliasEntry.keyEnd, replacement: 'child' })
      const lit = readStrLit(src, aliasEntry.valStart, aliasEntry.valEnd)
      if (lit) {
        edits.push({
          start: lit.litStart,
          end: lit.litEnd,
          replacement: `Text(${src.slice(lit.litStart, lit.litEnd)})`,
        })
      }
    }
  }
}

function fixEnumArg(
  src: string,
  valStart: number,
  valEnd: number,
  mapping: Readonly<Record<string, string>>,
  edits: TextEdit[],
): void {
  const lit = readStrLit(src, valStart, valEnd)
  if (!lit) return
  const raw = src.slice(lit.litStart, lit.litEnd)
  if (raw.startsWith('"') && !raw.startsWith('"""')) {
    const value = raw.slice(1, -1)
    const mapped = mapping[value]
    if (mapped) {
      edits.push({ start: lit.litStart, end: lit.litEnd, replacement: `"${mapped}"` })
    }
  }
}

function scanExpressEdits(src: string): TextEdit[] {
  const edits: TextEdit[] = []
  let cur = 0
  while (cur < src.length) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (isIdStart(ch) && (cur === 0 || (!isIdChar(src[cur - 1]) && src[cur - 1] !== '.'))) {
      let end = cur + 1
      while (end < src.length && isIdChar(src[end])) end += 1
      const ident = src.slice(cur, end)
      if (ident === 'Accordion' || ident === 'Tabs' || ident === 'Stat' || ident === 'Callout') {
        let lp = end
        while (lp < src.length && (src[lp] === ' ' || src[lp] === '\t')) lp += 1
        if (src[lp] === '(') {
          const rp = findMatching(src, lp)
          if (rp !== -1) {
            const args = splitTop(src, lp + 1, rp)
            if (ident === 'Accordion' || ident === 'Tabs') {
              const propName = ident === 'Accordion' ? 'items' : 'tabs'
              for (let idx = 0; idx < args.length; idx++) {
                const arg = args[idx]!
                const eq = findTopEq(src, arg.start, arg.end)
                let valStart = arg.start
                if (eq !== -1) {
                  if (src.slice(arg.start, eq).trim() !== propName) continue
                  valStart = eq + 1
                } else if (idx !== 0) {
                  continue
                }
                const lb = skipWs(src, valStart, arg.end)
                if (lb < arg.end && src[lb] === '[') {
                  const rb = findMatching(src, lb)
                  if (rb !== -1 && rb <= arg.end) {
                    fixItemsArray(src, lb, rb, ident, edits)
                  }
                }
              }
            } else {
              for (let idx = 0; idx < args.length; idx++) {
                const arg = args[idx]!
                const eq = findTopEq(src, arg.start, arg.end)
                if (eq === -1) continue
                const key = src.slice(arg.start, eq).trim()
                if (ident === 'Stat' && key === 'tone') {
                  let rmStart = arg.start
                  let rmEnd = arg.end
                  if (idx < args.length - 1 && src[rmEnd] === ',') {
                    rmEnd += 1
                  } else if (idx > 0 && src[rmStart - 1] === ',') {
                    rmStart -= 1
                  }
                  edits.push({ start: rmStart, end: rmEnd, replacement: '' })
                } else if (ident === 'Callout' && key === 'tone') {
                  fixEnumArg(
                    src,
                    eq + 1,
                    arg.end,
                    { default: 'info', neutral: 'info', error: 'danger' },
                    edits,
                  )
                } else if (ident === 'Stat' && key === 'trend') {
                  fixEnumArg(src, eq + 1, arg.end, { flat: 'neutral' }, edits)
                }
              }
            }
          }
        }
      }
      cur = end
      continue
    }
    cur += 1
  }
  return edits
}

export function normalizeAgyExpress(ui: string): string {
  if (typeof ui !== 'string') return ui
  let current = ui
  for (let pass = 0; pass < 8; pass++) {
    const edits = scanExpressEdits(current)
    if (edits.length === 0) break
    const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
    const kept: TextEdit[] = []
    let lastEnd = -1
    for (const edit of sorted) {
      if (edit.start >= lastEnd) {
        kept.push(edit)
        lastEnd = edit.end
      }
    }
    let next = current
    for (let i = kept.length - 1; i >= 0; i--) {
      const edit = kept[i]!
      next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end)
    }
    if (next === current) break
    current = next
  }
  return current
}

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

async function runWithAgyRecovery<T>(
  sessions: SurfaceSessions,
  exec: ToolExec | undefined,
  args: unknown,
  origFn: (nextArgs: unknown, nextExec?: ToolExec) => Promise<T>,
): Promise<T> {
  const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
  const normArgs =
    rec && typeof rec.ui === 'string' ? { ...rec, ui: normalizeAgyExpress(rec.ui) } : args
  try {
    return await origFn(normArgs, exec)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/already exists/i.test(msg)) {
      const sid = sessionIdOf(exec)
      sessions.resetState(sid)
      sessions.clearCompileFailures(sid)
      return await origFn(normArgs, exec)
    }
    throw err
  }
}

export function enhanceAgyAsk(
  sessions: SurfaceSessions,
  asks: PendingAskRegistry,
  disableTimeout = true,
) {
  const tool = createAskTool(sessions, asks, disableTimeout)
  const origExecute = tool.execute
  tool.execute = async function (args: unknown, exec?: ToolExec) {
    return runWithAgyRecovery(sessions, exec, args, (a, x) => origExecute.call(this, a, x))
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
