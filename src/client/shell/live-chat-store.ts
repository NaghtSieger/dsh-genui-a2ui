import type { ChatExternalStore } from './ToolView.tsx'

export interface LiveChatStoreHostLike {
  readonly sessions: {
    binding?(sessionId: string): unknown
    retainInfo?(sessionId: string):
      | {
          getSnapshot?(): unknown
          subscribe?(listener: () => void): () => void
        }
      | undefined
    readonly list?: {
      subscribe?(listener: () => void): () => void
    }
  }
  readonly uiConversation: {
    binding(sessionBinding: unknown): {
      target(name: 'chat'): ChatExternalStore
    }
  }
}

export interface LiveChatExternalStore extends ChatExternalStore {
  dispose(): void
}

export function resolveChatStoreFromHost(
  host: LiveChatStoreHostLike,
  sessionId: string | undefined,
): ChatExternalStore | undefined {
  if (sessionId === undefined || sessionId === '') return undefined
  if (host.sessions.binding === undefined) return undefined
  try {
    const binding = host.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    return host.uiConversation.binding(binding).target('chat')
  } catch {
    return undefined
  }
}

export function createLiveChatStore(
  host: LiveChatStoreHostLike,
  sessionId: string,
  onIdle?: () => void,
): LiveChatExternalStore {
  const listeners = new Set<() => void>()
  let currentStore: ChatExternalStore | undefined
  let unsubStore: (() => void) | undefined
  let unsubList: (() => void) | undefined
  let unsubRetain: (() => void) | undefined
  let disposed = false

  const safeOff = (fn: (() => void) | undefined) => {
    if (fn === undefined) return
    try {
      fn()
    } catch {}
  }

  const notify = () => {
    if (disposed || listeners.size === 0) return
    for (const listener of [...listeners]) {
      listener()
    }
  }

  const attachStore = (notifyOnChange: boolean) => {
    if (disposed) return
    const next = resolveChatStoreFromHost(host, sessionId)
    if (next === currentStore) {
      if (currentStore !== undefined && listeners.size > 0 && unsubStore === undefined) {
        unsubStore = currentStore.subscribe(notify)
      }
      return
    }
    safeOff(unsubStore)
    unsubStore = undefined
    currentStore = next
    if (currentStore !== undefined && listeners.size > 0) {
      unsubStore = currentStore.subscribe(notify)
    }
    if (notifyOnChange && listeners.size > 0) {
      notify()
    }
  }

  const teardown = () => {
    safeOff(unsubStore)
    unsubStore = undefined
    safeOff(unsubList)
    unsubList = undefined
    safeOff(unsubRetain)
    unsubRetain = undefined
    currentStore = undefined
  }

  const handleRebind = () => {
    attachStore(true)
  }

  return {
    subscribe(listener: () => void) {
      if (disposed) return () => {}
      const wasEmpty = listeners.size === 0
      listeners.add(listener)
      if (wasEmpty) {
        try {
          unsubRetain = host.sessions.retainInfo?.(sessionId)?.subscribe?.(handleRebind)
        } catch {
          unsubRetain = undefined
        }
        try {
          unsubList = host.sessions.list?.subscribe?.(handleRebind)
        } catch {
          unsubList = undefined
        }
        attachStore(false)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && !disposed) {
          teardown()
          onIdle?.()
        }
      }
    },
    getSnapshot() {
      if (disposed) return undefined
      const next = resolveChatStoreFromHost(host, sessionId)
      if (next !== currentStore) {
        if (listeners.size > 0) {
          attachStore(false)
        } else {
          currentStore = next
        }
      }
      return currentStore?.getSnapshot()
    },
    dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
      teardown()
    },
  }
}
