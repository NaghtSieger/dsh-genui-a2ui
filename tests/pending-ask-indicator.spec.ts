import { describe, expect, it, vi } from 'vitest'
import {
  type A2uiPendingInteraction,
  installPendingAskSync,
  type SessionListSnapshotLike,
} from '../src/client/shell/pending-ask-sync.ts'
import type { ChatExternalStore } from '../src/client/shell/ToolView.tsx'
import { a2uiAskProjectionDefinition, applyAskProjectionEvent } from '../src/host/ask-projection.ts'
import {
  ASK_PROJECTION_KEY,
  classifyPendingAskKind,
  parsePendingAskProjectionView,
} from '../src/shared/ask-kind.ts'

function createChatStore(initial: unknown): ChatExternalStore & {
  setSnapshot(next: unknown): void
} {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot as ReturnType<ChatExternalStore['getSnapshot']>,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setSnapshot(next) {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function makeAskChatSnapshot(
  callId: string,
  phase: 'preparing' | 'start',
  ui: string,
  title?: string,
) {
  const argsMap: Record<string, string> = { ui }
  if (title !== undefined) argsMap.title = title
  return {
    nodes: new Map([
      [
        `tc_${callId}`,
        {
          kind: 'tool-call',
          anchorSeq: 10,
          location: { turn: { turn: 1, status: 'open' } },
          data: {
            root: {
              callId,
              name: 'a2ui_ask',
              phase,
              args: {
                text: (field: string) => argsMap[field],
              },
            },
          },
        },
      ],
    ]),
  }
}

describe('classifyPendingAskKind', () => {
  it('classifies ApprovalCard, Checklist, and confirmation/approval prompts as approval', () => {
    expect(
      classifyPendingAskKind(
        'surface("s1")\nroot = ApprovalCard("Deploy", approveAction=Event("ok", {}))',
      ),
    ).toBe('approval')
    expect(classifyPendingAskKind('surface("s1")\nroot = Checklist("Risk Gate", items=[])')).toBe(
      'approval',
    )
    expect(
      classifyPendingAskKind(
        'surface("s1")\nroot = Card(Button(Text("按勾选执行"), action=Event("run", {})))',
        '后台无打扰方案确认',
      ),
    ).toBe('approval')
    expect(
      classifyPendingAskKind(
        'surface("s1")\nroot = Card(Button(Text("Go"), action=Event("approve_fix", {})))',
      ),
    ).toBe('approval')
  })

  it('classifies plain choice/parameter prompts as question', () => {
    expect(
      classifyPendingAskKind(
        'surface("s1")\n$/theme = "dark"\nroot = Card(Segmented("主题偏好", [{ value: "dark", label: "深色" }], value=$/theme))',
        '选择界面配色',
      ),
    ).toBe('question')
  })
})

describe('a2uiAskProjectionDefinition', () => {
  it('folds tool/call, tool/result, PTC dispatch, turn/end, and fork cut with stable references', () => {
    const init = a2uiAskProjectionDefinition.init({}, 5)
    expect(a2uiAskProjectionDefinition.key).toBe(ASK_PROJECTION_KEY)
    expect(a2uiAskProjectionDefinition.wire.summary).toBe(false)
    expect(a2uiAskProjectionDefinition.stateSchema.parse(init)).toEqual(init)
    expect(a2uiAskProjectionDefinition.wire.viewSchema.parse(init.view)).toEqual({ active: [] })

    const ignoredInherited = applyAskProjectionEvent(init, {
      seq: 3,
      type: 'tool/call',
      data: {
        name: 'a2ui_ask',
        callId: 'old_call',
        arguments: JSON.stringify({ ui: 'surface("x")\nroot = ApprovalCard("A")' }),
      },
    })
    expect(ignoredInherited).toBe(init)

    const afterCall = applyAskProjectionEvent(init, {
      seq: 5,
      type: 'tool/call',
      data: {
        name: 'a2ui_ask',
        callId: 'call_1',
        arguments: JSON.stringify({
          title: '确认部署',
          ui: 'surface("x")\nroot = ApprovalCard("Deploy")',
        }),
      },
    })
    expect(afterCall.view).toEqual({
      active: [{ callId: 'call_1', kind: 'approval' }],
    })
    expect(a2uiAskProjectionDefinition.wire.viewSchema.parse(afterCall.view)).toEqual(
      afterCall.view,
    )

    const unrelated = applyAskProjectionEvent(afterCall, {
      seq: 6,
      type: 'assistant/message',
      data: {},
    })
    expect(unrelated).toBe(afterCall)

    const afterResult = applyAskProjectionEvent(afterCall, {
      seq: 7,
      type: 'tool/result',
      data: {
        message: { toolCallId: 'call_1' },
      },
    })
    expect(afterResult.view).toBe(init.view)

    const afterPtcStart = applyAskProjectionEvent(afterResult, {
      seq: 8,
      type: 'tool/ptc-dispatch-start',
      data: {
        name: 'a2ui_ask',
        subCallId: 'ptc_1',
        arguments: { title: '选一个选项', ui: 'surface("q")\nroot = Card(Text("pick"))' },
      },
    })
    expect(afterPtcStart.view).toEqual({
      active: [{ callId: 'ptc_1', kind: 'question' }],
    })

    const afterTurnEnd = applyAskProjectionEvent(afterPtcStart, {
      seq: 9,
      type: 'turn/end',
      data: {},
    })
    expect(afterTurnEnd.view).toBe(init.view)
  })

  it('parses valid projection views and ignores malformed payloads', () => {
    expect(parsePendingAskProjectionView(null)).toEqual([])
    expect(parsePendingAskProjectionView({ active: [{ callId: '', kind: 'approval' }] })).toEqual(
      [],
    )
    expect(
      parsePendingAskProjectionView({
        active: [
          { callId: 'c1', kind: 'approval' },
          { callId: 'c2', kind: 'unknown' },
        ],
      }),
    ).toEqual([
      { callId: 'c1', kind: 'approval' },
      { callId: 'c2', kind: 'question' },
    ])
  })
})

describe('installPendingAskSync', () => {
  it('publishes active start-phase asks from chatStore and background asks from projectionsBySession', () => {
    let listSnapshot: SessionListSnapshotLike = {
      byId: {
        s_active: { running: true },
        s_bg: { running: true },
        s_stopped: { running: false },
      },
      projectionsBySession: {
        s_bg: {
          values: {
            [ASK_PROJECTION_KEY]: {
              active: [{ callId: 'bg_1', kind: 'approval' }],
            },
          },
        },
        s_stopped: {
          values: {
            [ASK_PROJECTION_KEY]: {
              active: [{ callId: 'stale_1', kind: 'approval' }],
            },
          },
        },
      },
    }
    const listListeners = new Set<() => void>()
    const notifyList = () => {
      for (const listener of [...listListeners]) listener()
    }

    const activeChat = createChatStore(
      makeAskChatSnapshot(
        'fg_1',
        'preparing',
        'surface("a")\nroot = ApprovalCard("Confirm")',
        '方案确认',
      ),
    )

    const livePublished = new Map<string, A2uiPendingInteraction>()
    const publish = vi.fn((interaction: A2uiPendingInteraction) => {
      livePublished.set(interaction.key, interaction)
      return () => {
        livePublished.delete(interaction.key)
      }
    })

    const dispose = installPendingAskSync(
      {
        sessions: {
          list: {
            getSnapshot: () => listSnapshot,
            subscribe: (listener) => {
              listListeners.add(listener)
              return () => {
                listListeners.delete(listener)
              }
            },
          },
        },
        resolveChatStore: (sid) => (sid === 's_active' ? activeChat : undefined),
      },
      publish,
    )

    expect([...livePublished.values()]).toEqual([
      {
        key: 'a2ui-ask:s_bg:bg_1',
        kind: 'approval',
        sessionId: 's_bg',
      },
    ])

    activeChat.setSnapshot(
      makeAskChatSnapshot(
        'fg_1',
        'start',
        'surface("a")\nroot = ApprovalCard("Confirm")',
        '方案确认',
      ),
    )

    expect([...livePublished.values()]).toEqual([
      {
        key: 'a2ui-ask:s_bg:bg_1',
        kind: 'approval',
        sessionId: 's_bg',
      },
      {
        key: 'a2ui-ask:s_active:fg_1',
        kind: 'approval',
        sessionId: 's_active',
      },
    ])

    activeChat.setSnapshot({ nodes: new Map() })
    expect([...livePublished.values()]).toEqual([
      {
        key: 'a2ui-ask:s_bg:bg_1',
        kind: 'approval',
        sessionId: 's_bg',
      },
    ])

    listSnapshot = {
      ...listSnapshot,
      projectionsBySession: {
        s_bg: {
          values: {
            [ASK_PROJECTION_KEY]: { active: [] },
          },
        },
      },
    }
    notifyList()
    expect([...livePublished.values()]).toEqual([])

    listSnapshot = {
      byId: { s_bg: { running: true } },
      projectionsBySession: {
        s_bg: {
          values: {
            [ASK_PROJECTION_KEY]: {
              active: [{ callId: 'bg_2', kind: 'question' }],
            },
          },
        },
      },
    }
    notifyList()
    expect([...livePublished.values()]).toEqual([
      {
        key: 'a2ui-ask:s_bg:bg_2',
        kind: 'question',
        sessionId: 's_bg',
      },
    ])

    dispose()
    expect([...livePublished.values()]).toEqual([])
  })

  it('clears active pending asks when a session-rewind user/message event is projected', () => {
    const init = a2uiAskProjectionDefinition.init({}, 1)
    const withAsk = applyAskProjectionEvent(init, {
      seq: 10,
      type: 'tool/call',
      data: {
        name: 'a2ui_ask',
        callId: 'call_rewind_1',
        arguments: JSON.stringify({ ui: 'surface("r")\nroot = ApprovalCard("Go")' }),
      },
    })
    expect(withAsk.view.active).toHaveLength(1)

    const afterNormalMsg = applyAskProjectionEvent(withAsk, {
      seq: 11,
      type: 'user/message',
      data: { source: { kind: 'user' } },
    })
    expect(afterNormalMsg).toBe(withAsk)

    const afterRewind = applyAskProjectionEvent(withAsk, {
      seq: 12,
      type: 'user/message',
      data: { source: { kind: 'session-rewind' } },
    })
    expect(afterRewind.view.active).toEqual([])
  })
})
