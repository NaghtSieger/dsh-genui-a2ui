import {
  ASK_PROJECTION_KEY,
  classifyPendingAskKind,
  parsePendingAskProjectionView,
  type PendingAskEntry,
  type PendingAskKind,
} from '../../shared/ask-kind.ts'
import type { ChatExternalStore } from './ToolView.tsx'
import { resolveActiveAskCall } from './turn-surfaces.ts'

export interface A2uiPendingInteraction {
  readonly key: string
  readonly kind: PendingAskKind
  readonly sessionId: string
}

export type PendingInteractionPublisher = (
  interaction: A2uiPendingInteraction,
  delegate: () => Promise<void>,
) => () => void

export interface UiSessionPendingLike {
  registerPendingInteraction?(
    precedence: (interaction: A2uiPendingInteraction) => number,
  ): PendingInteractionPublisher
}

export interface SessionListSnapshotLike {
  readonly byId?: Record<
    string,
    { readonly cwd?: string; readonly running?: boolean; readonly updatedAt?: number }
  >
  readonly projectionsBySession?: Record<string, { readonly values?: Record<string, unknown> }>
}

export interface PendingSyncHostLike {
  readonly sessions: {
    readonly list?: {
      getSnapshot?(): SessionListSnapshotLike | undefined
      subscribe?(listener: () => void): () => void
    }
  }
  resolveChatStore(sessionId: string): ChatExternalStore | undefined
}

const NOOP = () => Promise.resolve()

function drop(map: Map<string, { off: () => void }>, sid: string) {
  const rec = map.get(sid)
  if (!rec) return
  map.delete(sid)
  try {
    rec.off()
  } catch {}
}

export function installPendingAskSync(
  host: PendingSyncHostLike,
  publish: PendingInteractionPublisher,
): () => void {
  const pub = new Map<string, { callId: string; kind: PendingAskKind; off: () => void }>()
  const subs = new Map<string, { store: ChatExternalStore; off: () => void }>()
  let done = false

  const sync = () => {
    if (done) return
    const snap = host.sessions.list?.getSnapshot?.()
    const byId = snap?.byId ?? {}
    const projs = snap?.projectionsBySession ?? {}

    for (const sid of [...subs.keys()]) {
      if (!Object.hasOwn(byId, sid)) drop(subs, sid)
    }

    const want = new Map<string, PendingAskEntry>()
    for (const [sid, sum] of Object.entries(byId)) {
      const store = host.resolveChatStore(sid)
      const prev = subs.get(sid)
      if (!store) drop(subs, sid)
      else if (prev?.store !== store) {
        drop(subs, sid)
        subs.set(sid, { store, off: store.subscribe(sync) })
      }
      if (sum?.running === false) continue
      const ask = store ? resolveActiveAskCall(store.getSnapshot()) : null
      if (ask?.phase === 'start') {
        want.set(sid, { callId: ask.callId, kind: classifyPendingAskKind(ask.ui, ask.title) })
        continue
      }
      if (sum?.running !== true) continue
      const list = parsePendingAskProjectionView(projs[sid]?.values?.[ASK_PROJECTION_KEY])
      const last = list[list.length - 1]
      if (last) want.set(sid, last)
    }

    for (const [sid, prev] of [...pub]) {
      const next = want.get(sid)
      if (!next || next.callId !== prev.callId || next.kind !== prev.kind) drop(pub, sid)
    }

    for (const [sid, next] of want) {
      if (pub.has(sid)) continue
      try {
        pub.set(sid, {
          ...next,
          off: publish(
            { key: `a2ui-ask:${sid}:${next.callId}`, kind: next.kind, sessionId: sid },
            NOOP,
          ),
        })
      } catch {}
    }
  }

  sync()
  const offList = host.sessions.list?.subscribe?.(sync)
  return () => {
    done = true
    try {
      offList?.()
    } catch {}
    for (const sid of [...subs.keys()]) drop(subs, sid)
    for (const sid of [...pub.keys()]) drop(pub, sid)
  }
}
