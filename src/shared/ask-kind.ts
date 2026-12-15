export const ASK_PROJECTION_KEY = 'a2uiAsk'

export type PendingAskKind = 'approval' | 'question'

export interface PendingAskEntry {
  readonly callId: string
  readonly kind: PendingAskKind
}

export interface AskProjectionView {
  readonly active: readonly PendingAskEntry[]
}

const APPROVAL_RE =
  /\b(?:ApprovalCard|Checklist)\s*\(|\b(?:approve|reject)(?:Action|Label)\s*=|Event\s*\(\s*["'][^"']*(?:approve|confirm|apply|deploy|execute|authorize|allow|accept)[^"']*["']|审批|批准|授权|许可|风险门禁|确认(?:执行|修改|落盘|部署|操作)|按勾选执行|方案确认|\b(?:approv(?:e|al)|confirm(?:ation)?|authorize)\b/i

export function classifyPendingAskKind(ui?: string, title?: string): PendingAskKind {
  return (ui && APPROVAL_RE.test(ui)) || (title && APPROVAL_RE.test(title))
    ? 'approval'
    : 'question'
}

export function parsePendingAskProjectionView(raw: unknown): readonly PendingAskEntry[] {
  const active = raw && typeof raw === 'object' ? (raw as { active?: unknown }).active : null
  if (!Array.isArray(active) || active.length === 0) return []
  const out: PendingAskEntry[] = []
  for (const item of active) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { callId?: unknown; kind?: unknown }
    const callId = typeof rec.callId === 'string' ? rec.callId.trim() : ''
    if (callId) out.push({ callId, kind: rec.kind === 'approval' ? 'approval' : 'question' })
  }
  return out
}
