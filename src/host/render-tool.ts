import { A2uiError, type AgentToRendererMessage } from '@a2ui/agent'
import { z } from 'zod'
import { collectMessageSurfaceIds, isPlainRecord } from '../shared/a2ui-message.ts'
import { A2UI_LIMITS, normalizePlacement, type SurfacePlacement } from '../shared/catalog-schema.ts'
import type { RenderMeta } from '../shared/wire-types.ts'
import { RENDER_TOOL, type SurfaceSessions } from './generator.ts'

export { normalizePlacement, type RenderMeta }

export interface RenderValue {
  readonly status: 'rendered'
  readonly title: string | null
  readonly placement: SurfacePlacement
  readonly surfaceIds: string[]
  readonly messages: AgentToRendererMessage[]
  readonly qualityHint?: string | undefined
}

export type SessionOrigin = 'subagent' | 'side' | 'rewind'

export interface ToolExec {
  readonly callId?: string
  readonly signal?: AbortSignal
  readonly agent?: {
    readonly id?: string | number
    readonly options?: { readonly subagentDepth?: number }
    readonly session?: {
      readonly id?: string | number
      readonly header?: {
        readonly id?: string | number
        readonly createdAt?: number
        readonly parentSession?: string
        readonly parentSessionId?: string
        readonly origin?: SessionOrigin
        readonly delegationDepth?: number
      }
    }
  }
}

const PARAMETERS = {
  type: 'object',
  properties: {
    ui: {
      type: 'string',
      description:
        'Raw A2UI Express starting with surface("id") and root = ... (no tags or fences).',
    },
    title: {
      type: 'string',
      description: 'Short card header title.',
    },
    placement: {
      type: 'string',
      enum: ['answer', 'inline', 'dock'],
      description:
        '"answer" (default permanent card below reply), "inline" (collapsed inside the tool-call drawer), or "dock" (only when user explicitly requests workspace).',
    },
  },
  required: ['ui'],
  additionalProperties: false,
} as const

const MAX_TITLE_LEN = 200

const RenderArgsSchema = z
  .object({
    ui: z.string(),
    title: z.unknown().optional(),
    placement: z.unknown().optional(),
  })
  .passthrough()

let warnedLegacyBridgeArgs = false

function warnLegacyBridgeEncoding(reason: string): void {
  if (warnedLegacyBridgeArgs) return
  warnedLegacyBridgeArgs = true
  console.warn(
    `[dsh-genui-a2ui] Unwrapped non-standard a2ui_render arguments (${reason}); upstream tool bridge should pass a JSON object.`,
  )
}

export function resetRenderArgsWarningForTests(): void {
  warnedLegacyBridgeArgs = false
}

export function unwrapLegacyToolArgs(
  args: unknown,
  onLegacy?: (reason: string) => void,
): { readonly value: unknown; readonly rawUiFallback?: string } {
  let candidate: unknown = args
  for (let step = 0; step < 3; step++) {
    if (isPlainRecord(candidate) && 'arguments' in candidate && !('ui' in candidate)) {
      onLegacy?.('wrapped in { arguments }')
      candidate = candidate.arguments
      continue
    }
    if (typeof candidate === 'string') {
      const rawStr = candidate
      const trimmed = rawStr.trim()
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown
          onLegacy?.('string-encoded JSON object')
          candidate = parsed
          continue
        } catch {
          return { value: undefined, rawUiFallback: rawStr }
        }
      }
      return { value: undefined, rawUiFallback: rawStr }
    }
    break
  }
  return { value: candidate }
}

export function readArgs(args: unknown): {
  ui: string | undefined
  title: string | undefined
  placement: SurfacePlacement
} {
  const { value, rawUiFallback } = unwrapLegacyToolArgs(args, warnLegacyBridgeEncoding)
  if (rawUiFallback !== undefined) {
    return { ui: rawUiFallback, title: undefined, placement: 'answer' }
  }
  const parsed = RenderArgsSchema.safeParse(value)
  if (!parsed.success) {
    return { ui: undefined, title: undefined, placement: 'answer' }
  }
  const cleanTitle =
    typeof parsed.data.title === 'string' && parsed.data.title.trim() !== ''
      ? parsed.data.title.trim().slice(0, MAX_TITLE_LEN)
      : undefined
  return {
    ui: parsed.data.ui,
    title: cleanTitle,
    placement: normalizePlacement(parsed.data.placement),
  }
}

export function surfaceIdsOf(messages: readonly AgentToRendererMessage[]): string[] {
  const ids = new Set<string>()
  collectMessageSurfaceIds(messages, ids)
  return [...ids]
}

function nonEmptyId(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed !== '' ? trimmed : undefined
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return undefined
}

export function sessionIdOf(exec: ToolExec | undefined): string {
  return (
    nonEmptyId(exec?.agent?.session?.id) ??
    nonEmptyId(exec?.agent?.session?.header?.id) ??
    nonEmptyId(exec?.agent?.id) ??
    'global'
  )
}

function isPositiveSafeInteger(raw: unknown): boolean {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
}

export function isSubagentCall(exec: ToolExec | undefined): boolean {
  if (!exec) return false
  if (exec.agent?.session?.header?.origin === 'subagent') return true
  if (isPositiveSafeInteger(exec.agent?.session?.header?.delegationDepth)) return true
  if (isPositiveSafeInteger(exec.agent?.options?.subagentDepth)) return true
  return false
}

function describePlacement(placement: SurfacePlacement): string {
  switch (placement) {
    case 'dock':
      return 'pinned in the persistent workspace dock above the chat input'
    case 'inline':
      return 'shown inline in the tool stream'
    case 'answer':
      return 'shown directly BELOW your reply (refer to it as below/下方, never above/上方)'
  }
}

export function createRenderTool(sessions: SurfaceSessions) {
  return {
    name: RENDER_TOOL,
    description:
      'Render an inline A2UI 1.0 card (placement="answer" default; "dock" only on explicit request) whenever structured visuals beat prose: comparisons, >=2 metrics/trends/diagnostics, topologies/Mermaid, diffs/logs, 0ms calc(), or >600-char analysis (skip only <=5-line answers, single lookups, copy-paste text). Match widget to shape: KeyValue/EntityHeader, Comparison/Matrix, Timeline/Steps, DiffView/Code/LogViewer, ServiceGraph/FileTree/Tree/JsonTree, MetricRing/Tracker/26-kind Chart, Accordion/SourceList, Slider+calc(), short-cell Table (<=30c).',
    parameters: PARAMETERS,
    output: {
      schema: { type: 'object' },
      render(_args: unknown, value: RenderValue) {
        const ids = value.surfaceIds.length > 0 ? value.surfaceIds.join(', ') : 'none'
        const hint = value.qualityHint ?? ''
        return [
          {
            type: 'text',
            text: `UI rendered (surfaces: ${ids}, placement: ${value.placement}). The user sees it ${describePlacement(value.placement)}; do not restate it.${hint}`,
          },
        ]
      },
      presentationMeta(_args: unknown, value: RenderValue): RenderMeta {
        return {
          kind: 'dsh-a2ui',
          version: 1,
          title: value.title,
          placement: value.placement,
          surfaceIds: value.surfaceIds,
          messages: value.messages,
        }
      },
    },
    async execute(args: unknown, exec?: ToolExec): Promise<RenderValue> {
      if (isSubagentCall(exec)) {
        throw new Error(
          'a2ui_render cannot be called inside a background subagent because subagent tool outputs are not shown in the main chat stream. Return structured JSON/text findings to the parent agent so the parent agent can render the UI.',
        )
      }

      const sid = sessionIdOf(exec)
      const { ui, title, placement } = readArgs(args)
      if (ui === undefined || ui.trim() === '') {
        const fails = sessions.recordCompileFailure(sid, 'render')
        if (fails > A2UI_LIMITS.maxRepairsPerTurn) {
          sessions.clearCompileFailures(sid, 'render')
          throw new Error(
            `a2ui_render: \`ui\` must be a non-empty A2UI Express program.\nRepair limit (${A2UI_LIMITS.maxRepairsPerTurn}) reached for this turn. STOP calling a2ui_render now and answer the user directly in concise Markdown.`,
          )
        }
        throw new Error('a2ui_render: `ui` must be a non-empty A2UI Express program.')
      }

      let messages: AgentToRendererMessage[]
      try {
        messages = sessions.compile(sid, ui)
      } catch (error) {
        if (error instanceof A2uiError) {
          const fails = sessions.recordCompileFailure(sid, 'render')
          if (fails > A2UI_LIMITS.maxRepairsPerTurn) {
            sessions.clearCompileFailures(sid, 'render')
            throw new Error(
              `a2ui_render: the program was rejected — ${error.message}\nRepair limit (${A2UI_LIMITS.maxRepairsPerTurn}) reached for this turn. STOP calling a2ui_render now and answer the user directly in concise Markdown.`,
            )
          }
          throw new Error(
            `a2ui_render: the program was rejected — ${error.message}\nFix it silently and call a2ui_render again without mentioning compiler errors or retries to the user (retry ${fails}/${A2UI_LIMITS.maxRepairsPerTurn}; if using interactive inputs or functions, load the a2ui skill for exact signatures).`,
          )
        }
        throw error
      }

      if (messages.length === 0) {
        const fails = sessions.recordCompileFailure(sid, 'render')
        if (fails > A2UI_LIMITS.maxRepairsPerTurn) {
          sessions.clearCompileFailures(sid, 'render')
          throw new Error(
            `a2ui_render: the program produced no UI messages (is \`root\` assigned?).\nRepair limit (${A2UI_LIMITS.maxRepairsPerTurn}) reached for this turn. STOP calling a2ui_render now and answer the user directly in concise Markdown.`,
          )
        }
        throw new Error(
          `a2ui_render: the program produced no UI messages (is \`root\` assigned?). Fix it silently and retry without mentioning compiler errors to the user (${fails}/${A2UI_LIMITS.maxRepairsPerTurn}).`,
        )
      }

      sessions.clearCompileFailures(sid, 'render')
      return {
        status: 'rendered',
        title: title ?? null,
        placement,
        surfaceIds: surfaceIdsOf(messages),
        messages,
      }
    },
    presentCall(args: unknown) {
      const { title } = readArgs(args)
      return { card: 'generic', title: title ?? 'A2UI', kind: 'other' }
    },
    presentResult(args: unknown) {
      const { title } = readArgs(args)
      return { card: 'generic', title: title ?? 'A2UI' }
    },
  }
}
