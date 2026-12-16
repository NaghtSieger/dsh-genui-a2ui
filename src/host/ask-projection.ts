import { z } from 'zod'
import {
  ASK_PROJECTION_KEY,
  type AskProjectionView,
  classifyPendingAskKind,
  type PendingAskEntry,
} from '../shared/ask-kind.ts'
import { ASK_TOOL } from '../shared/constants.ts'

export interface AskProjectionState {
  readonly inheritedEventCount: number
  readonly view: AskProjectionView
}

const EMPTY_VIEW: AskProjectionView = { active: [] }

const pendingAskEntrySchema: z.ZodType<PendingAskEntry> = z
  .object({
    callId: z.string().min(1),
    kind: z.enum(['approval', 'question']),
  })
  .strict()

const askProjectionViewSchema: z.ZodType<AskProjectionView> = z
  .object({
    active: z.array(pendingAskEntrySchema),
  })
  .strict()

const askProjectionStateSchema: z.ZodType<AskProjectionState> = z
  .object({
    inheritedEventCount: z.number().int().nonnegative(),
    view: askProjectionViewSchema,
  })
  .strict()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseToolArgs(raw: unknown): { readonly ui?: string; readonly title?: string } {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return {}
    }
  }
  if (!isRecord(obj)) return {}
  return {
    ...(typeof obj.ui === 'string' ? { ui: obj.ui } : {}),
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
  }
}

function addActiveEntry(
  view: AskProjectionView,
  callId: string,
  rawArgs: unknown,
): AskProjectionView {
  const { ui, title } = parseToolArgs(rawArgs)
  const kind = classifyPendingAskKind(ui, title)
  const filtered = view.active.filter((item) => item.callId !== callId)
  return {
    active: [...filtered, { callId, kind }],
  }
}

function removeActiveEntry(view: AskProjectionView, callId: string): AskProjectionView {
  if (!view.active.some((item) => item.callId === callId)) return view
  const next = view.active.filter((item) => item.callId !== callId)
  return next.length === 0 ? EMPTY_VIEW : { active: next }
}

export interface SessionEventLike {
  readonly seq?: number | undefined
  readonly type: string
  readonly data?: unknown
}

export function applyAskProjectionEvent(
  state: AskProjectionState,
  event: SessionEventLike,
): AskProjectionState {
  if (typeof event.seq === 'number' && event.seq < state.inheritedEventCount) {
    return state
  }
  const data = isRecord(event.data) ? event.data : undefined
  switch (event.type) {
    case 'tool/call': {
      if (data === undefined || data.name !== ASK_TOOL) return state
      const callId = typeof data.callId === 'string' ? data.callId.trim() : ''
      if (callId === '') return state
      return {
        inheritedEventCount: state.inheritedEventCount,
        view: addActiveEntry(state.view, callId, data.arguments),
      }
    }
    case 'tool/ptc-dispatch-start': {
      if (data === undefined || data.name !== ASK_TOOL) return state
      const callId = typeof data.subCallId === 'string' ? data.subCallId.trim() : ''
      if (callId === '') return state
      return {
        inheritedEventCount: state.inheritedEventCount,
        view: addActiveEntry(state.view, callId, data.arguments),
      }
    }
    case 'tool/result': {
      if (state.view.active.length === 0 || data === undefined) return state
      const message = isRecord(data.message) ? data.message : undefined
      const source = message !== undefined && isRecord(message.source) ? message.source : undefined
      const rawId =
        typeof message?.toolCallId === 'string'
          ? message.toolCallId
          : typeof source?.callId === 'string'
            ? source.callId
            : ''
      const callId = rawId.trim()
      if (callId === '') return state
      const nextView = removeActiveEntry(state.view, callId)
      if (nextView === state.view) return state
      return {
        inheritedEventCount: state.inheritedEventCount,
        view: nextView,
      }
    }
    case 'tool/ptc-dispatch': {
      if (state.view.active.length === 0 || data === undefined) return state
      const callId = typeof data.subCallId === 'string' ? data.subCallId.trim() : ''
      if (callId === '') return state
      const nextView = removeActiveEntry(state.view, callId)
      if (nextView === state.view) return state
      return {
        inheritedEventCount: state.inheritedEventCount,
        view: nextView,
      }
    }
    case 'turn/end': {
      if (state.view.active.length === 0) return state
      return {
        inheritedEventCount: state.inheritedEventCount,
        view: EMPTY_VIEW,
      }
    }
    case 'user/message': {
      if (state.view.active.length === 0 || data === undefined) return state
      const source = isRecord(data.source) ? data.source : undefined
      if (source?.kind !== 'session-rewind') return state
      return {
        inheritedEventCount: state.inheritedEventCount,
        view: EMPTY_VIEW,
      }
    }
    default:
      return state
  }
}

export const a2uiAskProjectionDefinition = {
  key: ASK_PROJECTION_KEY,
  stateSchema: askProjectionStateSchema,
  stateVersion: 1,
  init: (_header: unknown, inheritedEventCount?: number): AskProjectionState => ({
    inheritedEventCount:
      typeof inheritedEventCount === 'number' &&
      Number.isInteger(inheritedEventCount) &&
      inheritedEventCount >= 0
        ? inheritedEventCount
        : 0,
    view: EMPTY_VIEW,
  }),
  apply: applyAskProjectionEvent,
  wire: {
    viewSchema: askProjectionViewSchema,
    view: (state: AskProjectionState): AskProjectionView => state.view,
    summary: false,
  },
}
