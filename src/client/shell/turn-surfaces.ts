import type { AgentToRendererMessage } from '@a2ui/agent'
import {
  ASK_TOOL,
  normalizePlacement,
  RENDER_TOOL,
  type SurfacePlacement,
} from '../../shared/constants.ts'
import type { AskMeta, RenderMeta } from '../../shared/wire-types.ts'

export const A2UI_SURFACE_NODE_KIND = 'a2ui-surface'

export interface SettledA2uiCall {
  readonly callId: string
  readonly turn: number
  readonly seq: number
  readonly title: string | null
  readonly placement: SurfacePlacement
  readonly surfaceIds: readonly string[]
  readonly messages: readonly AgentToRendererMessage[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractSurfaceIds(messages: readonly AgentToRendererMessage[]): string[] {
  const ids = new Set<string>()
  for (const msg of messages) {
    if (!isRecord(msg)) continue
    for (const val of Object.values(msg)) {
      if (isRecord(val) && typeof val.surfaceId === 'string') {
        ids.add(val.surfaceId)
      }
    }
  }
  return [...ids]
}

function parseMetaMessages(raw: unknown): AgentToRendererMessage[] | null {
  if (!Array.isArray(raw)) return null
  const messages = raw.filter((m): m is AgentToRendererMessage => isRecord(m))
  return messages.length > 0 ? messages : null
}

export function parseRenderMeta(meta: unknown): RenderMeta | null {
  if (!isRecord(meta)) return null
  if (meta.kind !== undefined && meta.kind !== 'dsh-a2ui') return null
  if (meta.version !== 1) return null
  const messages = parseMetaMessages(meta.messages)
  if (messages === null) return null
  const title =
    typeof meta.title === 'string' && meta.title.trim() !== '' ? meta.title.trim() : null
  const placement = normalizePlacement(meta.placement)
  const surfaceIds = Array.isArray(meta.surfaceIds)
    ? meta.surfaceIds.filter((s): s is string => typeof s === 'string')
    : extractSurfaceIds(messages)
  return {
    kind: 'dsh-a2ui',
    version: 1,
    title,
    placement,
    surfaceIds,
    messages,
  }
}

export function parseAskMeta(meta: unknown): AskMeta | null {
  if (!isRecord(meta) || meta.kind !== 'dsh-a2ui-ask' || meta.version !== 1) return null
  const messages = parseMetaMessages(meta.messages)
  if (messages === null) return null
  const status = meta.status
  if (status !== 'answered' && status !== 'skipped' && status !== 'timed_out') return null
  return {
    kind: 'dsh-a2ui-ask',
    version: 1,
    status,
    callId: typeof meta.callId === 'string' ? meta.callId : '',
    title: typeof meta.title === 'string' && meta.title.trim() !== '' ? meta.title.trim() : null,
    action: typeof meta.action === 'string' ? meta.action : null,
    userMessage: typeof meta.userMessage === 'string' ? meta.userMessage : null,
    context: isRecord(meta.context) ? meta.context : null,
    surfaceIds: Array.isArray(meta.surfaceIds)
      ? meta.surfaceIds.filter((s): s is string => typeof s === 'string')
      : extractSurfaceIds(messages),
    messages,
  }
}

interface ConversationEvent {
  readonly type: string
  readonly seq: number
  readonly surfaceOp?: string
  readonly data?: Record<string, unknown>
}

interface EventMatch {
  readonly event: ConversationEvent
  readonly location: {
    readonly kind?: string
    readonly turn?: { readonly turn?: number; readonly status?: string }
  }
}

interface NodeContext {
  readonly key: string
  readonly id: string
  readonly start?: EventMatch
  readonly matches: readonly EventMatch[]
  readonly state?: {
    readonly isRenderTool: boolean
    readonly settled?: SettledA2uiCall
  }
}

function turnNumberOf(match: EventMatch | undefined): number {
  const fromLoc = match?.location?.turn?.turn
  if (typeof fromLoc === 'number') return fromLoc
  const fromData = match?.event.data?.turn
  return typeof fromData === 'number' ? fromData : 0
}

interface NormalizedResultEvent {
  readonly callId: string
  readonly meta: Record<string, unknown>
  readonly isRenderNamed: boolean
}

function readStartEvent(event: ConversationEvent): string | null {
  const data = event.data
  if (!isRecord(data) || data.name !== RENDER_TOOL) return null
  const rawId =
    event.type === 'tool/call'
      ? data.callId
      : event.type === 'tool/ptc-dispatch-start'
        ? data.subCallId
        : undefined
  return typeof rawId === 'string' && rawId !== '' ? rawId : null
}

function readResultEvent(event: ConversationEvent): NormalizedResultEvent | null {
  const data = event.data
  if (!isRecord(data) || !isRecord(data.meta)) return null
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return null
  if (event.type === 'tool/result') {
    const message = data.message
    if (!isRecord(message) || message.isError === true) return null
    const source = message.source
    const callId = isRecord(source) && typeof source.callId === 'string' ? source.callId : ''
    if (callId === '') return null
    const sourceName = isRecord(source) && typeof source.name === 'string' ? source.name : undefined
    return {
      callId,
      meta: data.meta,
      isRenderNamed: sourceName === undefined || sourceName === RENDER_TOOL,
    }
  }
  if (event.type === 'tool/ptc-dispatch') {
    if (data.isError === true) return null
    const callId = typeof data.subCallId === 'string' ? data.subCallId : ''
    if (callId === '') return null
    return {
      callId,
      meta: data.meta,
      isRenderNamed: data.name === RENDER_TOOL,
    }
  }
  return null
}

function extractSettledFromResult(
  match: EventMatch,
  requireExplicitKind: boolean,
): SettledA2uiCall | undefined {
  const result = readResultEvent(match.event)
  if (result === null) return undefined
  if (requireExplicitKind && result.meta.kind !== 'dsh-a2ui') return undefined
  if (!requireExplicitKind && result.meta.kind !== 'dsh-a2ui' && !result.isRenderNamed) {
    return undefined
  }
  const meta = parseRenderMeta(result.meta)
  if (meta === null) return undefined
  return {
    callId: result.callId,
    turn: turnNumberOf(match),
    seq: match.event.seq,
    title: meta.title,
    placement: meta.placement,
    surfaceIds: meta.surfaceIds,
    messages: meta.messages,
  }
}

export const a2uiSurfaceNodeDefinition = {
  kind: A2UI_SURFACE_NODE_KIND,
  target: 'chat',
  match: (event: ConversationEvent) => {
    const startCallId = readStartEvent(event)
    if (startCallId !== null) return { id: startCallId, role: 'start' as const }
    const result = readResultEvent(event)
    if (result === null) return null
    if (result.meta.kind === 'dsh-a2ui') return { id: result.callId, role: 'start' as const }
    return result.isRenderNamed ? { id: result.callId, role: 'update' as const } : null
  },
  start: (_ctx: unknown, match: EventMatch) => {
    if (readStartEvent(match.event) !== null) {
      return { isRenderTool: true }
    }
    const settled = extractSettledFromResult(match, true)
    return settled !== undefined ? { isRenderTool: true, settled } : { isRenderTool: false }
  },
  update: (ctx: NodeContext, match: EventMatch) => {
    const prev = ctx.state ?? { isRenderTool: false }
    if (!prev.isRenderTool) {
      const standalone = extractSettledFromResult(match, true)
      return standalone !== undefined ? { isRenderTool: true, settled: standalone } : prev
    }
    const settled = extractSettledFromResult(match, false)
    return settled !== undefined ? { ...prev, settled } : prev
  },
  buildViewNode: (ctx: NodeContext) => {
    const settled = ctx.state?.settled
    const anchorMatch = ctx.start ?? ctx.matches[0]
    if (settled === undefined || anchorMatch === undefined) return null
    return {
      key: ctx.key,
      kind: A2UI_SURFACE_NODE_KIND,
      id: ctx.id,
      target: 'chat',
      anchorSeq: settled.seq,
      location: anchorMatch.location,
      visibility: 'hidden' as const,
      data: settled,
    }
  },
}

export const a2uiSurfaceEventMatchers = {
  'tool/call': a2uiSurfaceNodeDefinition.match,
  'tool/result': a2uiSurfaceNodeDefinition.match,
  'tool/ptc-dispatch-start': a2uiSurfaceNodeDefinition.match,
  'tool/ptc-dispatch': a2uiSurfaceNodeDefinition.match,
} as const satisfies Record<string, typeof a2uiSurfaceNodeDefinition.match>

export interface ChatTargetSnapshot {
  readonly order?: readonly string[]
  readonly nodes: {
    get?(key: string): { readonly kind: string } | undefined
    values(): Iterable<{
      readonly kind: string
      readonly id?: string
      readonly anchorSeq: number
      readonly location?: { readonly turn?: { readonly turn?: number; readonly status?: string } }
      readonly data: unknown
    }>
  }
}

export function isChatTimelineActive(snapshot: ChatTargetSnapshot | undefined): boolean {
  if (snapshot === undefined) return false
  if (Array.isArray(snapshot.order) && typeof snapshot.nodes.get === 'function') {
    return snapshot.order.some((key) => snapshot.nodes.get!(key)?.kind !== 'command')
  }
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'command') return true
  }
  return false
}

const MAX_SUBCALL_DEPTH = 12

type ToolCallWalkAction = 'continue' | 'skip' | 'stop'

function walkToolCallBlocks(
  root: unknown,
  anchorSeq: number,
  visit: (block: Record<string, unknown>, effectiveSeq: number) => ToolCallWalkAction | undefined,
): void {
  let maxSeenSeq: number | undefined
  const walk = (block: unknown, depth: number): boolean => {
    if (!isRecord(block) || depth > MAX_SUBCALL_DEPTH) return false
    const effectiveSeq =
      typeof block.seq === 'number'
        ? block.seq
        : maxSeenSeq !== undefined
          ? Math.max(anchorSeq, maxSeenSeq + 1)
          : anchorSeq
    const action = visit(block, effectiveSeq)
    if (action === 'stop') return true
    if (typeof block.seq === 'number') {
      maxSeenSeq = maxSeenSeq === undefined ? block.seq : Math.max(maxSeenSeq, block.seq)
    }
    if (action === 'skip') return false
    const subCalls = block.subCalls
    if (!Array.isArray(subCalls)) return false
    for (let i = 0; i < subCalls.length; i += 1) {
      if (walk(subCalls[i], depth + 1)) return true
    }
    return false
  }
  walk(root, 0)
}

export function isTurnClosedForCall(
  snapshot: ChatTargetSnapshot | undefined,
  callId: string,
): boolean {
  if (snapshot === undefined || callId === '') return false
  for (const node of snapshot.nodes.values()) {
    if (node.kind === A2UI_SURFACE_NODE_KIND) {
      const data = node.data as SettledA2uiCall | undefined
      if (node.id === callId || data?.callId === callId) {
        return node.location?.turn?.status === 'closed'
      }
      continue
    }
    if (node.kind === 'tool-call') {
      let found = node.id === callId
      if (!found) {
        const root = isRecord(node.data) ? node.data.root : undefined
        walkToolCallBlocks(root, node.anchorSeq, (block) => {
          if (block.callId === callId) {
            found = true
            return 'stop'
          }
          return undefined
        })
      }
      if (found) {
        return node.location?.turn?.status === 'closed'
      }
    }
  }
  return false
}

const orderedCallsCache = new WeakMap<ChatTargetSnapshot, readonly SettledA2uiCall[]>()

function collectOrderedCalls(snapshot: ChatTargetSnapshot | undefined): readonly SettledA2uiCall[] {
  if (snapshot === undefined) return []
  const cached = orderedCallsCache.get(snapshot)
  if (cached !== undefined) return cached
  const calls: SettledA2uiCall[] = []
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== A2UI_SURFACE_NODE_KIND) continue
    const data = node.data as SettledA2uiCall | undefined
    if (data !== undefined) {
      calls.push({
        ...data,
        placement: data.placement ?? 'answer',
      })
    }
  }
  calls.sort((a, b) => a.seq - b.seq)
  orderedCallsCache.set(snapshot, calls)
  return calls
}

export function filterMessagesBySurfaceIds(
  messages: readonly AgentToRendererMessage[],
  allowedIds: ReadonlySet<string>,
): AgentToRendererMessage[] {
  if (allowedIds.size === 0) return []
  const out: AgentToRendererMessage[] = []
  for (const msg of messages) {
    if (!isRecord(msg)) continue
    let keep = false
    for (const val of Object.values(msg)) {
      if (isRecord(val) && typeof val.surfaceId === 'string' && allowedIds.has(val.surfaceId)) {
        keep = true
        break
      }
    }
    if (keep) out.push(msg)
  }
  return out
}

export function resolveSessionMessages(
  snapshot: ChatTargetSnapshot | undefined,
): AgentToRendererMessage[] {
  return collectOrderedCalls(snapshot).flatMap((c) => c.messages)
}

export function findCallSeq(
  snapshot: ChatTargetSnapshot | undefined,
  callId: string,
): number | undefined {
  if (snapshot === undefined || callId === '') return undefined
  let best: number | undefined
  for (const node of snapshot.nodes.values()) {
    if (node.kind === A2UI_SURFACE_NODE_KIND) {
      const data = node.data as SettledA2uiCall | undefined
      if (node.id === callId || data?.callId === callId) {
        const seq = typeof data?.seq === 'number' ? data.seq : node.anchorSeq
        best = best === undefined ? seq : Math.max(best, seq)
      }
      continue
    }
    if (node.kind === 'tool-call') {
      const root = isRecord(node.data) ? node.data.root : undefined
      let matchedSeq: number | undefined
      walkToolCallBlocks(root, node.anchorSeq, (block, effectiveSeq) => {
        if (block.callId === callId) {
          matchedSeq = effectiveSeq
          return 'stop'
        }
        return undefined
      })
      const seq = matchedSeq ?? (node.id === callId ? node.anchorSeq : undefined)
      if (seq !== undefined) {
        best = best === undefined ? seq : Math.max(best, seq)
      }
    }
  }
  return best
}

export function resolveSupersededSurfaceIdsAfterCall(
  snapshot: ChatTargetSnapshot | undefined,
  surfaceIds: readonly string[],
  callSeq: number | undefined,
): ReadonlySet<string> {
  if (snapshot === undefined || callSeq === undefined || surfaceIds.length === 0) {
    return new Set()
  }
  const targetSet = new Set(surfaceIds)
  const superseded = new Set<string>()
  for (const call of collectOrderedCalls(snapshot)) {
    if (call.seq <= callSeq) continue
    for (const id of call.surfaceIds) {
      if (targetSet.has(id)) superseded.add(id)
    }
    for (const msg of call.messages) {
      const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
      if (del && typeof del.surfaceId === 'string' && targetSet.has(del.surfaceId)) {
        superseded.add(del.surfaceId)
      }
    }
  }
  return superseded
}

export function buildReplayMessagesForSurfaceCall(
  snapshot: ChatTargetSnapshot | undefined,
  currentMessages: readonly AgentToRendererMessage[],
  targetSurfaceIds: readonly string[] | ReadonlySet<string>,
  beforeSeq?: number,
): readonly AgentToRendererMessage[] {
  const targets =
    targetSurfaceIds instanceof Set ? [...targetSurfaceIds] : [...new Set(targetSurfaceIds)]
  if (targets.length === 0) return currentMessages
  const createdInCurrent = new Set<string>()
  for (const msg of currentMessages) {
    if (!isRecord(msg)) continue
    const created = (msg as Record<string, unknown>).createSurface
    if (isRecord(created) && typeof created.surfaceId === 'string') {
      createdInCurrent.add(created.surfaceId)
    }
  }
  const missingIds = new Set<string>()
  for (const id of targets) {
    if (!createdInCurrent.has(id)) missingIds.add(id)
  }
  if (missingIds.size === 0) return currentMessages
  const priorCalls = collectOrderedCalls(snapshot).filter(
    (call) => beforeSeq === undefined || call.seq < beforeSeq,
  )
  const prior = filterMessagesBySurfaceIds(
    priorCalls.flatMap((call) => call.messages),
    missingIds,
  )
  return prior.length > 0 ? [...prior, ...currentMessages] : currentMessages
}

export interface TurnTailBatch {
  readonly title: string | null
  readonly surfaceTitles: ReadonlyMap<string, string>
  readonly visibleSurfaceIds: ReadonlySet<string>
  readonly supersededSurfaceIds: ReadonlySet<string>
  readonly messages: readonly AgentToRendererMessage[]
  readonly latestSeq: number
  readonly superseded: boolean
  readonly allSuperseded: boolean
}

function buildVisibleSurfaceTitles(
  titles: ReadonlyMap<string, string>,
  visibleIds: ReadonlySet<string>,
): { readonly surfaceTitles: ReadonlyMap<string, string>; readonly sharedTitle: string | null } {
  const surfaceTitles = new Map<string, string>()
  const uniqueTitles = new Set<string>()
  for (const id of visibleIds) {
    const t = titles.get(id)
    if (t !== undefined) {
      surfaceTitles.set(id, t)
      uniqueTitles.add(t)
    }
  }
  if (visibleIds.size === 1) {
    const onlyTitle = surfaceTitles.values().next().value
    return { surfaceTitles, sharedTitle: onlyTitle ?? null }
  }
  if (uniqueTitles.size === 1 && surfaceTitles.size === visibleIds.size) {
    const onlyTitle = uniqueTitles.values().next().value
    return { surfaceTitles, sharedTitle: onlyTitle ?? null }
  }
  return { surfaceTitles, sharedTitle: null }
}

function serializeSurfaceTitles(surfaceTitles: ReadonlyMap<string, string>): string {
  if (surfaceTitles.size === 0) return ''
  const parts: string[] = []
  for (const [id, title] of surfaceTitles) {
    parts.push(`${id}=${title}`)
  }
  return parts.join('\u001f')
}

const turnTailBySnapshot = new WeakMap<ChatTargetSnapshot, Map<number, TurnTailBatch | null>>()
const turnTailMemo = new Map<string, { sig: string; batch: TurnTailBatch }>()
const MAX_TURN_TAIL_MEMO = 256

export function resolveTurnTailBatch(
  snapshot: ChatTargetSnapshot | undefined,
  turnNumber: number,
): TurnTailBatch | null {
  if (snapshot === undefined) return null
  const snapMap = turnTailBySnapshot.get(snapshot)
  if (snapMap?.has(turnNumber)) {
    return snapMap.get(turnNumber) ?? null
  }
  const allCalls = collectOrderedCalls(snapshot)
  let targetSnapMap = snapMap
  if (allCalls.length === 0) {
    if (targetSnapMap === undefined) {
      targetSnapMap = new Map()
      turnTailBySnapshot.set(snapshot, targetSnapMap)
    }
    targetSnapMap.set(turnNumber, null)
    return null
  }

  const upToTurn: SettledA2uiCall[] = []
  const inThisTurnAnswer: SettledA2uiCall[] = []
  const laterUpdatedIds = new Set<string>()
  const dockedIdsUpToTurn = new Set<string>()
  const visibleSurfaceIds = new Set<string>()
  const titleBySurface = new Map<string, string>()
  let lastTitle: string | null = null
  let latestSeq = 0

  for (const call of allCalls) {
    if (call.turn <= turnNumber) {
      upToTurn.push(call)
      if (call.placement === 'dock') {
        for (const id of call.surfaceIds) {
          dockedIdsUpToTurn.add(id)
          visibleSurfaceIds.delete(id)
        }
        for (const msg of call.messages) {
          const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
          if (del && typeof del.surfaceId === 'string') {
            dockedIdsUpToTurn.delete(del.surfaceId)
            titleBySurface.delete(del.surfaceId)
          }
          const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
          if (created && typeof created.surfaceId === 'string') {
            dockedIdsUpToTurn.add(created.surfaceId)
            visibleSurfaceIds.delete(created.surfaceId)
          }
        }
      } else {
        if (call.title !== null) {
          for (const id of call.surfaceIds) {
            if (!dockedIdsUpToTurn.has(id)) {
              titleBySurface.set(id, call.title)
            }
          }
        }
        if (call.turn === turnNumber && call.placement === 'answer') {
          inThisTurnAnswer.push(call)
          if (call.title !== null) lastTitle = call.title
          if (call.seq > latestSeq) latestSeq = call.seq
          for (const id of call.surfaceIds) {
            if (!dockedIdsUpToTurn.has(id)) {
              visibleSurfaceIds.add(id)
            }
          }
        }
        for (const msg of call.messages) {
          const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
          if (del && typeof del.surfaceId === 'string') {
            dockedIdsUpToTurn.delete(del.surfaceId)
            visibleSurfaceIds.delete(del.surfaceId)
            titleBySurface.delete(del.surfaceId)
          }
          const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
          if (created && typeof created.surfaceId === 'string') {
            dockedIdsUpToTurn.delete(created.surfaceId)
            if (call.title !== null) {
              titleBySurface.set(created.surfaceId, call.title)
            }
            if (call.turn === turnNumber && call.placement === 'answer') {
              visibleSurfaceIds.add(created.surfaceId)
            }
          }
        }
      }
    } else {
      for (const id of call.surfaceIds) laterUpdatedIds.add(id)
    }
  }

  if (targetSnapMap === undefined) {
    targetSnapMap = new Map()
    turnTailBySnapshot.set(snapshot, targetSnapMap)
  }

  if (inThisTurnAnswer.length === 0 || visibleSurfaceIds.size === 0) {
    targetSnapMap.set(turnNumber, null)
    return null
  }

  const supersededSurfaceIds = new Set<string>()
  for (const id of visibleSurfaceIds) {
    if (laterUpdatedIds.has(id)) {
      supersededSurfaceIds.add(id)
    }
  }
  const superseded = supersededSurfaceIds.size > 0
  const allSuperseded = supersededSurfaceIds.size === visibleSurfaceIds.size

  const messages = filterMessagesBySurfaceIds(
    upToTurn.flatMap((call) => call.messages),
    visibleSurfaceIds,
  )

  const { surfaceTitles, sharedTitle } = buildVisibleSurfaceTitles(
    titleBySurface,
    visibleSurfaceIds,
  )
  const batchTitle = visibleSurfaceIds.size === 1 ? (sharedTitle ?? lastTitle) : sharedTitle

  const firstCallId = inThisTurnAnswer[0]?.callId ?? String(turnNumber)
  const memoKey = `${firstCallId}::${turnNumber}`
  const sig = `${latestSeq}|${superseded ? 1 : 0}|${allSuperseded ? 1 : 0}|${[...supersededSurfaceIds].join(',')}|${messages.length}|${[...visibleSurfaceIds].join(',')}|${batchTitle ?? ''}|${serializeSurfaceTitles(surfaceTitles)}`
  const prev = turnTailMemo.get(memoKey)
  if (
    prev !== undefined &&
    prev.sig === sig &&
    prev.batch.messages.length === messages.length &&
    prev.batch.messages.every((m, idx) => m === messages[idx])
  ) {
    turnTailMemo.delete(memoKey)
    turnTailMemo.set(memoKey, prev)
    targetSnapMap.set(turnNumber, prev.batch)
    return prev.batch
  }

  const batch: TurnTailBatch = {
    title: batchTitle,
    surfaceTitles,
    visibleSurfaceIds,
    supersededSurfaceIds,
    messages,
    latestSeq,
    superseded,
    allSuperseded,
  }
  turnTailMemo.delete(memoKey)
  if (turnTailMemo.size >= MAX_TURN_TAIL_MEMO) {
    const oldest = turnTailMemo.keys().next().value
    if (oldest !== undefined) turnTailMemo.delete(oldest)
  }
  turnTailMemo.set(memoKey, { sig, batch })
  targetSnapMap.set(turnNumber, batch)
  return batch
}

export interface DockBatch {
  readonly title: string | null
  readonly surfaceTitles: ReadonlyMap<string, string>
  readonly visibleSurfaceIds: ReadonlySet<string>
  readonly messages: readonly AgentToRendererMessage[]
  readonly latestSeq: number
}

const dockBySnapshot = new WeakMap<ChatTargetSnapshot, DockBatch | null>()
const dockMemoByKey = new Map<string, { sig: string; batch: DockBatch }>()
const MAX_DOCK_MEMO = 64

export function collectDeletedSurfaceIds(
  snapshot: ChatTargetSnapshot | undefined,
): ReadonlySet<string> {
  const deleted = new Set<string>()
  for (const call of collectOrderedCalls(snapshot)) {
    for (const msg of call.messages) {
      const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
      if (del && typeof del.surfaceId === 'string' && del.surfaceId !== '') {
        deleted.add(del.surfaceId)
        continue
      }
      const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
      if (created && typeof created.surfaceId === 'string' && created.surfaceId !== '') {
        deleted.delete(created.surfaceId)
      }
    }
  }
  return deleted
}

export function resolveDockBatch(snapshot: ChatTargetSnapshot | undefined): DockBatch | null {
  if (snapshot === undefined) return null
  if (dockBySnapshot.has(snapshot)) {
    return dockBySnapshot.get(snapshot) ?? null
  }
  const allCalls = collectOrderedCalls(snapshot)
  if (allCalls.length === 0) {
    dockBySnapshot.set(snapshot, null)
    return null
  }

  const dockedIds = new Set<string>()
  const titleBySurface = new Map<string, string>()
  let lastTitle: string | null = null
  let latestSeq = 0

  for (const call of allCalls) {
    const touchesDock = call.placement === 'dock' || call.surfaceIds.some((id) => dockedIds.has(id))
    if (!touchesDock) continue

    let updatedExistingDocked = false
    const touchedDockedIds = new Set<string>()
    for (const msg of call.messages) {
      const del = (msg as { deleteSurface?: { surfaceId?: unknown } }).deleteSurface
      if (del && typeof del.surfaceId === 'string') {
        dockedIds.delete(del.surfaceId)
        titleBySurface.delete(del.surfaceId)
        continue
      }
      const created = (msg as { createSurface?: { surfaceId?: unknown } }).createSurface
      if (created && typeof created.surfaceId === 'string') {
        if (call.placement === 'dock') {
          dockedIds.add(created.surfaceId)
          touchedDockedIds.add(created.surfaceId)
          updatedExistingDocked = true
        } else {
          dockedIds.delete(created.surfaceId)
          titleBySurface.delete(created.surfaceId)
        }
        continue
      }
      const sid = extractSurfaceIds([msg])[0] ?? null
      if (sid !== null) {
        if (call.placement === 'dock') {
          dockedIds.add(sid)
          touchedDockedIds.add(sid)
          updatedExistingDocked = true
        } else if (dockedIds.has(sid)) {
          touchedDockedIds.add(sid)
          updatedExistingDocked = true
        }
      }
    }
    if (updatedExistingDocked) {
      if (call.title !== null) {
        lastTitle = call.title
        for (const sid of touchedDockedIds) {
          titleBySurface.set(sid, call.title)
        }
      }
      if (call.seq > latestSeq) latestSeq = call.seq
    }
  }

  if (dockedIds.size === 0) {
    dockBySnapshot.set(snapshot, null)
    return null
  }

  const messages = filterMessagesBySurfaceIds(
    allCalls.flatMap((call) => call.messages),
    dockedIds,
  )
  const { surfaceTitles, sharedTitle } = buildVisibleSurfaceTitles(titleBySurface, dockedIds)
  const batchTitle = dockedIds.size === 1 ? (sharedTitle ?? lastTitle) : sharedTitle
  const memoKey = allCalls[0]?.callId ?? 'dock'
  const sig = `${memoKey}::${latestSeq}|${messages.length}|${[...dockedIds].join(',')}|${batchTitle ?? ''}|${serializeSurfaceTitles(surfaceTitles)}`
  const prev = dockMemoByKey.get(memoKey)
  if (
    prev !== undefined &&
    prev.sig === sig &&
    prev.batch.messages.length === messages.length &&
    prev.batch.messages.every((m, idx) => m === messages[idx])
  ) {
    dockMemoByKey.delete(memoKey)
    dockMemoByKey.set(memoKey, prev)
    dockBySnapshot.set(snapshot, prev.batch)
    return prev.batch
  }
  const batch: DockBatch = {
    title: batchTitle,
    surfaceTitles,
    visibleSurfaceIds: dockedIds,
    messages,
    latestSeq,
  }
  dockMemoByKey.delete(memoKey)
  if (dockMemoByKey.size >= MAX_DOCK_MEMO) {
    const oldest = dockMemoByKey.keys().next().value
    if (oldest !== undefined) dockMemoByKey.delete(oldest)
  }
  dockMemoByKey.set(memoKey, { sig, batch })
  dockBySnapshot.set(snapshot, batch)
  return batch
}

export function parseA2uiEnabledFromStatusText(text: string): boolean | null {
  if (text.includes('已开启') || /\benabled\b/i.test(text)) return true
  if (text.includes('已关闭') || /\bdisabled\b/i.test(text)) return false
  return null
}

export function resolveLatestA2uiCommandState(
  snapshot: ChatTargetSnapshot | undefined,
): { readonly seq: number; readonly enabled: boolean } | null {
  if (snapshot === undefined) return null
  let latest: { seq: number; enabled: boolean } | null = null
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'command') continue
    const data = node.data as
      | {
          readonly name?: unknown
          readonly seq?: unknown
          readonly outcome?: { readonly kind?: unknown; readonly text?: unknown } | null
        }
      | undefined
    if (data?.name !== 'a2ui') continue
    if (data.outcome?.kind !== 'success' || typeof data.outcome.text !== 'string') continue
    const enabled = parseA2uiEnabledFromStatusText(data.outcome.text)
    if (enabled === null) continue
    const seq = typeof data.seq === 'number' ? data.seq : node.anchorSeq
    if (latest === null || seq >= latest.seq) {
      latest = { seq, enabled }
    }
  }
  return latest
}

export interface ActiveAskCall {
  readonly callId: string
  readonly phase: 'preparing' | 'start'
  readonly title: string | undefined
  readonly ui: string
}

interface LatestActiveAsk {
  readonly seq: number
  readonly ask: ActiveAskCall
}

function readTextArg(args: unknown, field: string): string | undefined {
  if (!isRecord(args) || typeof args.text !== 'function') return undefined
  const val = (args as { readonly text: (name: string) => unknown }).text(field)
  return typeof val === 'string' ? val : undefined
}

function readTextFromRawArgs(raw: unknown, field: string): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (isRecord(parsed) && typeof parsed[field] === 'string') {
        return parsed[field]
      }
    } catch {
      return undefined
    }
    return undefined
  }
  if (isRecord(raw) && typeof raw[field] === 'string') {
    return raw[field]
  }
  return undefined
}

export function readBlockTextArg(block: unknown, field: string): string | undefined {
  if (!isRecord(block)) return undefined
  const fromReader = readTextArg(block.args, field)
  if (fromReader !== undefined) return fromReader
  if (isRecord(block.args) && typeof block.args[field] === 'string') {
    return block.args[field]
  }
  const fromBlockRaw = readTextFromRawArgs(block.argsRaw, field)
  if (fromBlockRaw !== undefined) return fromBlockRaw
  if (isRecord(block.call)) {
    return readTextFromRawArgs(block.call.argsRaw, field)
  }
  return undefined
}

export function resolveActiveAskCall(
  snapshot: ChatTargetSnapshot | undefined,
): ActiveAskCall | null {
  if (snapshot === undefined) return null
  const best: { current: LatestActiveAsk | null } = { current: null }
  for (const node of snapshot.nodes.values()) {
    if (node.kind !== 'tool-call') continue
    if (node.location?.turn?.status === 'closed') continue
    const root = isRecord(node.data) ? node.data.root : undefined
    walkToolCallBlocks(root, node.anchorSeq, (block, effectiveSeq) => {
      if (block.kind !== undefined || block.interrupted === true) return 'skip'
      if (
        block.name === ASK_TOOL &&
        (block.phase === 'preparing' || block.phase === 'start') &&
        typeof block.callId === 'string' &&
        block.callId !== ''
      ) {
        const shouldReplace =
          best.current === null ||
          effectiveSeq > best.current.seq ||
          (effectiveSeq === best.current.seq &&
            (block.phase === 'start' || best.current.ask.phase !== 'start'))
        if (shouldReplace) {
          const rawTitle = readBlockTextArg(block, 'title')?.trim()
          best.current = {
            seq: effectiveSeq,
            ask: {
              callId: block.callId,
              phase: block.phase,
              title: rawTitle && rawTitle !== '' ? rawTitle : undefined,
              ui: readBlockTextArg(block, 'ui') ?? '',
            },
          }
        }
      }
      return undefined
    })
  }
  return best.current?.ask ?? null
}
