import { describe, expect, it } from 'vitest'
import { createLiveChatStore } from '../src/client/shell/live-chat-store.ts'
import {
  A2UI_SURFACE_NODE_KIND,
  a2uiSurfaceNodeDefinition,
  buildReplayMessagesForSurfaceCall,
  type ChatTargetSnapshot,
  findCallSeq,
  isTurnClosedForCall,
  parseAskMeta,
  parseRenderMeta,
  readBlockTextArg,
  resolveActiveAskCall,
  resolveDockBatch,
  resolveTurnTailBatch,
} from '../src/client/shell/turn-surfaces.ts'

describe('turn-surfaces projection', () => {
  it('projects a2ui_render tool/call + tool/result into hidden chat nodes and replays cross-turn updates', () => {
    const meta1 = parseRenderMeta({
      kind: 'dsh-a2ui',
      version: 1,
      title: '第一轮面板',
      surfaceIds: ['panel'],
      messages: [
        { version: '1.0', createSurface: { surfaceId: 'panel', catalogId: 'basic' } } as never,
      ],
    })
    const meta2 = parseRenderMeta({
      kind: 'dsh-a2ui',
      version: 1,
      title: '第二轮更新',
      surfaceIds: ['panel'],
      messages: [
        {
          version: '1.0',
          updateDataModel: { surfaceId: 'panel', path: '/count', value: 2 },
        } as never,
      ],
    })
    expect(meta1).not.toBeNull()
    expect(meta2).not.toBeNull()

    const callMatch = {
      event: { type: 'tool/call', seq: 10, data: { name: 'a2ui_render', callId: 'c1', turn: 1 } },
      location: { kind: 'step', turn: { turn: 1, status: 'closed' } },
    }
    const resultMatch = {
      event: {
        type: 'tool/result',
        seq: 11,
        surfaceOp: 'append',
        data: { turn: 1, message: { source: { callId: 'c1' }, isError: false }, meta: meta1 },
      },
      location: { kind: 'step', turn: { turn: 1, status: 'closed' } },
    }

    const s0 = a2uiSurfaceNodeDefinition.start({}, callMatch)
    const s1 = a2uiSurfaceNodeDefinition.update(
      { key: 'a2ui:c1', id: 'c1', start: callMatch, matches: [callMatch, resultMatch], state: s0 },
      resultMatch,
    )
    const node1 = a2uiSurfaceNodeDefinition.buildViewNode({
      key: 'a2ui:c1',
      id: 'c1',
      start: callMatch,
      matches: [callMatch, resultMatch],
      state: s1,
    })
    expect(node1?.visibility).toBe('hidden')
    expect(node1?.kind).toBe(A2UI_SURFACE_NODE_KIND)

    const node2 = {
      key: 'a2ui:c2',
      kind: A2UI_SURFACE_NODE_KIND,
      id: 'c2',
      anchorSeq: 22,
      location: { turn: { turn: 2, status: 'running' } },
      data: {
        callId: 'c2',
        turn: 2,
        seq: 22,
        title: meta2!.title,
        surfaceIds: meta2!.surfaceIds,
        messages: meta2!.messages,
      },
    }

    const snapshot: ChatTargetSnapshot = {
      nodes: {
        values: () => [node1!, node2],
      },
    }

    expect(isTurnClosedForCall(snapshot, 'c1')).toBe(true)
    expect(isTurnClosedForCall(snapshot, 'c2')).toBe(false)

    const turn1Batch = resolveTurnTailBatch(snapshot, 1)
    expect(turn1Batch?.messages).toHaveLength(1)
    expect([...(turn1Batch?.visibleSurfaceIds ?? [])]).toEqual(['panel'])

    const turn2Batch = resolveTurnTailBatch(snapshot, 2)
    expect(turn2Batch?.messages).toHaveLength(2)
    expect(turn2Batch?.title).toBe('第二轮更新')
    expect(turn2Batch?.surfaceTitles.get('panel')).toBe('第二轮更新')
  })

  it('preserves distinct per-surface titles when one turn renders multiple answer surfaces without overwriting the first card', () => {
    const budgetNode = {
      key: 'a2ui:c_budget',
      kind: A2UI_SURFACE_NODE_KIND,
      id: 'c_budget',
      anchorSeq: 10,
      location: { turn: { turn: 1, status: 'closed' } },
      data: {
        callId: 'c_budget',
        turn: 1,
        seq: 10,
        title: '哈尔滨4天3晚 · 两人预算与行程',
        placement: 'answer' as const,
        surfaceIds: ['harbin_budget'],
        messages: [
          {
            version: '1.0',
            createSurface: { surfaceId: 'harbin_budget', catalogId: 'basic' },
          } as never,
        ],
      },
    }
    const wearNode = {
      key: 'a2ui:c_wear',
      kind: A2UI_SURFACE_NODE_KIND,
      id: 'c_wear',
      anchorSeq: 12,
      location: { turn: { turn: 1, status: 'closed' } },
      data: {
        callId: 'c_wear',
        turn: 1,
        seq: 12,
        title: '哈尔滨12月初 · 穿衣与装备清单',
        placement: 'answer' as const,
        surfaceIds: ['harbin_wear'],
        messages: [
          {
            version: '1.0',
            createSurface: { surfaceId: 'harbin_wear', catalogId: 'basic' },
          } as never,
        ],
      },
    }

    const snap: ChatTargetSnapshot = {
      nodes: { values: () => [budgetNode, wearNode] },
    }
    const batch = resolveTurnTailBatch(snap, 1)
    expect(batch).not.toBeNull()
    expect(batch?.title).toBeNull()
    expect(batch?.surfaceTitles.get('harbin_budget')).toBe('哈尔滨4天3晚 · 两人预算与行程')
    expect(batch?.surfaceTitles.get('harbin_wear')).toBe('哈尔滨12月初 · 穿衣与装备清单')

    const sameTitleSnap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          budgetNode,
          { ...wearNode, data: { ...wearNode.data, title: '哈尔滨4天3晚 · 两人预算与行程' } },
        ],
      },
    }
    expect(resolveTurnTailBatch(sameTitleSnap, 1)?.title).toBe('哈尔滨4天3晚 · 两人预算与行程')

    const multiDockSnap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          { ...budgetNode, data: { ...budgetNode.data, placement: 'dock' as const } },
          { ...wearNode, data: { ...wearNode.data, placement: 'dock' as const } },
        ],
      },
    }
    const dockBatch = resolveDockBatch(multiDockSnap)
    expect(dockBatch?.title).toBeNull()
    expect(dockBatch?.surfaceTitles.get('harbin_budget')).toBe('哈尔滨4天3晚 · 两人预算与行程')
    expect(dockBatch?.surfaceTitles.get('harbin_wear')).toBe('哈尔滨12月初 · 穿衣与装备清单')

    const deletedSnap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          budgetNode,
          wearNode,
          {
            key: 'a2ui:c_del',
            kind: A2UI_SURFACE_NODE_KIND,
            id: 'c_del',
            anchorSeq: 15,
            location: { turn: { turn: 1, status: 'closed' } },
            data: {
              callId: 'c_del',
              turn: 1,
              seq: 15,
              title: null,
              placement: 'answer' as const,
              surfaceIds: ['harbin_wear'],
              messages: [{ version: '1.0', deleteSurface: { surfaceId: 'harbin_wear' } } as never],
            },
          },
        ],
      },
    }
    const afterDelete = resolveTurnTailBatch(deletedSnap, 1)
    expect(afterDelete?.title).toBe('哈尔滨4天3晚 · 两人预算与行程')
    expect(afterDelete?.surfaceTitles.has('harbin_wear')).toBe(false)
    expect(afterDelete?.surfaceTitles.get('harbin_budget')).toBe('哈尔滨4天3晚 · 两人预算与行程')
  })

  it('projects PTC tool/ptc-dispatch-start and tool/ptc-dispatch events for answer, dock, standalone replay, and rejects errors', () => {
    const answerMeta1 = parseRenderMeta({
      kind: 'dsh-a2ui',
      version: 1,
      title: '无锡一周天气预报',
      placement: 'answer',
      surfaceIds: ['wuxi_weather'],
      messages: [
        {
          version: '1.0',
          createSurface: { surfaceId: 'wuxi_weather', catalogId: 'basic' },
        } as never,
      ],
    })
    const answerMeta2 = parseRenderMeta({
      kind: 'dsh-a2ui',
      version: 1,
      title: '无锡天气已刷新',
      placement: 'answer',
      surfaceIds: ['wuxi_weather'],
      messages: [
        {
          version: '1.0',
          updateDataModel: { surfaceId: 'wuxi_weather', path: '/temp', value: 24 },
        } as never,
      ],
    })
    const dockMeta = parseRenderMeta({
      kind: 'dsh-a2ui',
      version: 1,
      title: 'PTC 进度条',
      placement: 'dock',
      surfaceIds: ['ptc_dock'],
      messages: [
        { version: '1.0', createSurface: { surfaceId: 'ptc_dock', catalogId: 'basic' } } as never,
      ],
    })

    const startEvt = {
      type: 'tool/ptc-dispatch-start',
      seq: 30,
      data: {
        rootCallId: 'call_rc_1',
        parentCallId: 'call_rc_1',
        subCallId: 'call_rc_1:ptc:1',
        name: 'a2ui_render',
        arguments: { title: '无锡一周天气预报', ui: 'surface("wuxi_weather")' },
      },
    }
    const doneEvt = {
      type: 'tool/ptc-dispatch',
      seq: 31,
      data: {
        rootCallId: 'call_rc_1',
        parentCallId: 'call_rc_1',
        subCallId: 'call_rc_1:ptc:1',
        name: 'a2ui_render',
        arguments: { title: '无锡一周天气预报', ui: 'surface("wuxi_weather")' },
        isError: false,
        content: [{ type: 'text', text: 'UI rendered' }],
        meta: answerMeta1,
      },
    }
    expect(a2uiSurfaceNodeDefinition.match(startEvt)).toEqual({
      id: 'call_rc_1:ptc:1',
      role: 'start',
    })
    expect(a2uiSurfaceNodeDefinition.match(doneEvt)).toEqual({
      id: 'call_rc_1:ptc:1',
      role: 'start',
    })

    const startMatch = {
      event: startEvt,
      location: { kind: 'step', turn: { turn: 1, status: 'closed' } },
    }
    const doneMatch = {
      event: doneEvt,
      location: { kind: 'step', turn: { turn: 1, status: 'closed' } },
    }
    const s0 = a2uiSurfaceNodeDefinition.start({}, startMatch)
    const s1 = a2uiSurfaceNodeDefinition.update(
      {
        key: 'a2ui:call_rc_1:ptc:1',
        id: 'call_rc_1:ptc:1',
        start: startMatch,
        matches: [startMatch, doneMatch],
        state: s0,
      },
      doneMatch,
    )
    const node1 = a2uiSurfaceNodeDefinition.buildViewNode({
      key: 'a2ui:call_rc_1:ptc:1',
      id: 'call_rc_1:ptc:1',
      start: startMatch,
      matches: [startMatch, doneMatch],
      state: s1,
    })
    expect(node1).not.toBeNull()
    expect(node1?.kind).toBe(A2UI_SURFACE_NODE_KIND)
    expect(node1?.data.callId).toBe('call_rc_1:ptc:1')

    const standaloneDoneMatch = {
      event: {
        type: 'tool/ptc-dispatch',
        seq: 42,
        data: {
          rootCallId: 'call_rc_2',
          parentCallId: 'call_rc_2',
          subCallId: 'call_rc_2:ptc:1',
          name: 'a2ui_render',
          arguments: {},
          isError: false,
          content: [],
          meta: answerMeta2,
        },
      },
      location: { kind: 'step', turn: { turn: 2, status: 'open' } },
    }
    const standaloneState = a2uiSurfaceNodeDefinition.start({}, standaloneDoneMatch)
    const node2 = a2uiSurfaceNodeDefinition.buildViewNode({
      key: 'a2ui:call_rc_2:ptc:1',
      id: 'call_rc_2:ptc:1',
      start: standaloneDoneMatch,
      matches: [standaloneDoneMatch],
      state: standaloneState,
    })
    expect(node2).not.toBeNull()

    const dockDoneMatch = {
      event: {
        type: 'tool/ptc-dispatch',
        seq: 43,
        data: {
          rootCallId: 'call_rc_2',
          parentCallId: 'call_rc_2',
          subCallId: 'call_rc_2:ptc:2',
          name: 'a2ui_render',
          arguments: {},
          isError: false,
          content: [],
          meta: dockMeta,
        },
      },
      location: { kind: 'step', turn: { turn: 2, status: 'open' } },
    }
    const dockNode = a2uiSurfaceNodeDefinition.buildViewNode({
      key: 'a2ui:call_rc_2:ptc:2',
      id: 'call_rc_2:ptc:2',
      start: dockDoneMatch,
      matches: [dockDoneMatch],
      state: a2uiSurfaceNodeDefinition.start({}, dockDoneMatch),
    })
    expect(dockNode).not.toBeNull()

    const failedPtcMatch = {
      event: {
        type: 'tool/ptc-dispatch',
        seq: 44,
        data: {
          rootCallId: 'call_rc_2',
          parentCallId: 'call_rc_2',
          subCallId: 'call_rc_2:ptc:3',
          name: 'a2ui_render',
          arguments: {},
          isError: true,
          content: [{ type: 'text', text: 'compile error' }],
          meta: answerMeta1,
        },
      },
      location: { kind: 'step', turn: { turn: 2, status: 'open' } },
    }
    expect(a2uiSurfaceNodeDefinition.match(failedPtcMatch.event)).toBeNull()
    const failedNode = a2uiSurfaceNodeDefinition.buildViewNode({
      key: 'a2ui:call_rc_2:ptc:3',
      id: 'call_rc_2:ptc:3',
      start: failedPtcMatch,
      matches: [failedPtcMatch],
      state: a2uiSurfaceNodeDefinition.start({}, failedPtcMatch),
    })
    expect(failedNode).toBeNull()

    expect(
      a2uiSurfaceNodeDefinition.match({
        type: 'tool/ptc-dispatch',
        seq: 45,
        data: {
          rootCallId: 'call_rc_2',
          parentCallId: 'call_rc_2',
          subCallId: 'call_rc_2:ptc:4',
          name: 'read_file',
          arguments: { path: 'package.json' },
          isError: false,
          content: [],
        },
      }),
    ).toBeNull()

    const snapshot: ChatTargetSnapshot = {
      nodes: { values: () => [node1!, node2!, dockNode!] },
    }
    const t1 = resolveTurnTailBatch(snapshot, 1)
    expect(t1?.title).toBe('无锡一周天气预报')
    expect(t1?.superseded).toBe(true)
    const t2 = resolveTurnTailBatch(snapshot, 2)
    expect(t2?.title).toBe('无锡天气已刷新')
    expect(t2?.messages).toHaveLength(2)
    const dock = resolveDockBatch(snapshot)
    expect(dock?.title).toBe('PTC 进度条')
    expect([...(dock?.visibleSurfaceIds ?? [])]).toEqual(['ptc_dock'])
  })

  it('rejects malformed meta arrays and errored or non-append tool/result events consistently', () => {
    expect(
      parseRenderMeta({
        kind: 'dsh-a2ui',
        version: 1,
        messages: [null],
      }),
    ).toBeNull()
    expect(
      parseAskMeta({
        kind: 'dsh-a2ui-ask',
        version: 1,
        status: 'answered',
        messages: [null],
      }),
    ).toBeNull()
    expect(
      a2uiSurfaceNodeDefinition.match({
        type: 'tool/result',
        seq: 46,
        surfaceOp: 'append',
        data: {
          message: { source: { callId: 'c_err' }, isError: true },
          meta: { kind: 'dsh-a2ui', version: 1, messages: [{}] },
        },
      }),
    ).toBeNull()
    expect(
      a2uiSurfaceNodeDefinition.match({
        type: 'tool/result',
        seq: 47,
        surfaceOp: 'remove',
        data: {
          message: { source: { callId: 'c_rem' }, isError: false },
          meta: { kind: 'dsh-a2ui', version: 1, messages: [{}] },
        },
      }),
    ).toBeNull()
    expect(
      a2uiSurfaceNodeDefinition.match({
        type: 'tool/result',
        seq: 48,
        data: {
          message: { source: { callId: 'c_plain' }, isError: false },
        },
      }),
    ).toBeNull()
  })

  it('aligns canonical effectiveSeq between findCallSeq and resolveActiveAskCall without leaking maxSeq', () => {
    const runningPtcAskSnap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          {
            kind: 'tool-call',
            id: 'call_other_open',
            anchorSeq: 51,
            location: { turn: { turn: 3, status: 'open' } },
            data: {
              root: {
                kind: undefined,
                phase: 'start',
                callId: 'call_other_open',
                name: 'a2ui_ask',
                args: { text: (k: string) => (k === 'title' ? 12345 : null) },
              },
            },
          },
          {
            kind: 'tool-call',
            id: 'call_rc_ask',
            anchorSeq: 50,
            location: { turn: { turn: 3, status: 'open' } },
            data: {
              root: {
                phase: 'start',
                callId: 'call_rc_ask',
                name: 'run_code',
                subCalls: [
                  {
                    kind: 'tool-result',
                    seq: 51,
                    callId: 'call_rc_ask:ptc:1',
                    name: 'a2ui_ask',
                  },
                  {
                    kind: undefined,
                    phase: 'start',
                    callId: 'call_rc_ask:ptc:2',
                    name: 'a2ui_ask',
                    args: {
                      text: (k: string) =>
                        k === 'title'
                          ? 'PTC 确认发布'
                          : k === 'ui'
                            ? 'surface("ask_ptc")\nroot = Button(Text("确认"), action=Event("ok"))'
                            : undefined,
                    },
                    subCalls: [],
                  },
                ],
              },
            },
          },
          {
            kind: 'tool-call',
            id: 'call_outer_id_only',
            anchorSeq: 40,
            location: { turn: { turn: 3, status: 'open' } },
            data: {
              root: {
                phase: 'start',
                callId: 'different_root_id',
                name: 'run_code',
                subCalls: [
                  {
                    kind: 'tool-result',
                    seq: 49,
                    callId: 'different_root_id:ptc:1',
                    name: 'read_file',
                  },
                ],
              },
            },
          },
          {
            kind: A2UI_SURFACE_NODE_KIND,
            id: 'call_rc_ask:ptc:1',
            anchorSeq: 51,
            location: { turn: { turn: 3, status: 'open' } },
            data: {
              callId: 'call_rc_ask:ptc:1',
              turn: 3,
              seq: 51,
              title: '订单初稿',
              placement: 'answer',
              surfaceIds: ['ask_ptc'],
              messages: [
                {
                  version: '1.0',
                  createSurface: { surfaceId: 'ask_ptc', catalogId: 'basic' },
                } as never,
              ],
            },
          },
        ],
      },
    }

    expect(resolveActiveAskCall(runningPtcAskSnap)).toEqual({
      callId: 'call_rc_ask:ptc:2',
      phase: 'start',
      title: 'PTC 确认发布',
      ui: 'surface("ask_ptc")\nroot = Button(Text("确认"), action=Event("ok"))',
    })
    expect(findCallSeq(runningPtcAskSnap, 'call_outer_id_only')).toBe(40)
    expect(findCallSeq(runningPtcAskSnap, 'call_rc_ask:ptc:1')).toBe(51)
    const ptc2Seq = findCallSeq(runningPtcAskSnap, 'call_rc_ask:ptc:2')
    expect(ptc2Seq).toBe(52)
    const replayed = buildReplayMessagesForSurfaceCall(
      runningPtcAskSnap,
      [
        {
          version: '1.0',
          updateDataModel: { surfaceId: 'ask_ptc', path: '/ok', value: true },
        } as never,
      ],
      ['ask_ptc'],
      ptc2Seq,
    )
    expect(replayed).toHaveLength(2)
    expect(isTurnClosedForCall(runningPtcAskSnap, 'call_rc_ask:ptc:2')).toBe(false)

    const nonStringArgsSnap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          {
            kind: 'tool-call',
            id: 'call_bad_args',
            anchorSeq: 80,
            location: { turn: { turn: 6, status: 'open' } },
            data: {
              root: {
                kind: undefined,
                phase: 'start',
                callId: 'call_bad_args',
                name: 'a2ui_ask',
                args: { text: () => 42 },
              },
            },
          },
        ],
      },
    }
    expect(resolveActiveAskCall(nonStringArgsSnap)).toEqual({
      callId: 'call_bad_args',
      phase: 'start',
      title: undefined,
      ui: '',
    })

    const closedAndInterruptedSnap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          {
            kind: 'tool-call',
            id: 'call_rc_closed',
            anchorSeq: 60,
            location: { turn: { turn: 4, status: 'closed' } },
            data: {
              root: {
                kind: 'tool-result',
                callId: 'call_rc_closed',
                name: 'run_code',
                subCalls: [
                  {
                    kind: 'tool-result',
                    seq: 62,
                    callId: 'call_rc_closed:ptc:1',
                    name: 'a2ui_render',
                  },
                ],
              },
            },
          },
          {
            kind: 'tool-call',
            id: 'call_rc_interrupted',
            anchorSeq: 70,
            location: { turn: { turn: 5, status: 'open' } },
            data: {
              root: {
                phase: 'start',
                callId: 'call_rc_interrupted',
                name: 'run_code',
                interrupted: true,
                subCalls: [
                  {
                    phase: 'start',
                    callId: 'call_rc_interrupted:ptc:1',
                    name: 'a2ui_ask',
                    args: { text: () => 'surface("x")' },
                  },
                ],
              },
            },
          },
        ],
      },
    }

    expect(isTurnClosedForCall(closedAndInterruptedSnap, 'call_rc_closed:ptc:1')).toBe(true)
    expect(findCallSeq(closedAndInterruptedSnap, 'call_rc_closed:ptc:1')).toBe(62)
    expect(resolveActiveAskCall(closedAndInterruptedSnap)).toBeNull()
  })

  it('falls back to argsRaw and prefers start over preparing at equal seq', () => {
    expect(
      readBlockTextArg(
        { argsRaw: JSON.stringify({ title: 'Raw Title', ui: 'surface("r")\nroot = Text("ok")' }) },
        'title',
      ),
    ).toBe('Raw Title')
    expect(
      readBlockTextArg(
        {
          call: {
            name: 'a2ui_ask',
            argsRaw: JSON.stringify({ ui: 'surface("c")\nroot = Text("x")' }),
          },
        },
        'ui',
      ),
    ).toBe('surface("c")\nroot = Text("x")')

    const snap: ChatTargetSnapshot = {
      nodes: {
        values: () => [
          {
            kind: 'tool-call',
            id: 'call_start',
            anchorSeq: 50,
            location: { turn: { turn: 2, status: 'open' } },
            data: {
              root: {
                phase: 'start',
                callId: 'call_start',
                name: 'a2ui_ask',
                argsRaw: JSON.stringify({
                  title: '审批确认',
                  ui: 'surface("ask_raw")\nroot = ApprovalCard("OK")',
                }),
              },
            },
          },
          {
            kind: 'tool-call',
            id: 'call_prep',
            anchorSeq: 50,
            location: { turn: { turn: 2, status: 'open' } },
            data: {
              root: {
                phase: 'preparing',
                callId: 'call_prep',
                name: 'a2ui_ask',
                args: { text: () => 'partial' },
              },
            },
          },
        ],
      },
    }

    expect(resolveActiveAskCall(snap)).toEqual({
      callId: 'call_start',
      phase: 'start',
      title: '审批确认',
      ui: 'surface("ask_raw")\nroot = ApprovalCard("OK")',
    })
  })

  it('rebinds createLiveChatStore across late materialization and binding swaps', () => {
    const makeMockStore = (initial: ChatTargetSnapshot | undefined) => {
      let snap = initial
      const listeners = new Set<() => void>()
      return {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn)
          return () => {
            listeners.delete(fn)
          }
        },
        push(next: ChatTargetSnapshot | undefined) {
          snap = next
          for (const fn of [...listeners]) fn()
        },
        listenerCount: () => listeners.size,
      }
    }

    const snapA: ChatTargetSnapshot = { nodes: { values: () => [] } }
    const snapB: ChatTargetSnapshot = { nodes: { values: () => [] } }
    const snapB2: ChatTargetSnapshot = { nodes: { values: () => [] } }
    const storeA = makeMockStore(snapA)
    const storeB = makeMockStore(snapB)
    let activeBinding: { readonly store: ReturnType<typeof makeMockStore> } | undefined
    const listListeners = new Set<() => void>()
    const retainListeners = new Set<() => void>()
    let idleCalls = 0

    const live = createLiveChatStore(
      {
        sessions: {
          binding: () => activeBinding as never,
          retainInfo: () => ({
            subscribe: (fn) => {
              retainListeners.add(fn)
              return () => {
                retainListeners.delete(fn)
              }
            },
          }),
          list: {
            subscribe: (fn) => {
              listListeners.add(fn)
              return () => {
                listListeners.delete(fn)
              }
            },
          },
        },
        uiConversation: {
          binding: (b) => ({
            target: () => (b as { readonly store: ReturnType<typeof makeMockStore> }).store,
          }),
        },
      },
      'sess-rebind',
      () => {
        idleCalls += 1
      },
    )

    expect(live.getSnapshot()).toBeUndefined()
    let notifications = 0
    const unsub = live.subscribe(() => {
      notifications += 1
    })
    expect(live.getSnapshot()).toBeUndefined()

    activeBinding = { store: storeA }
    for (const fn of [...retainListeners]) fn()
    expect(notifications).toBe(1)
    expect(live.getSnapshot()).toBe(snapA)
    expect(storeA.listenerCount()).toBe(1)

    activeBinding = { store: storeB }
    for (const fn of [...listListeners]) fn()
    expect(notifications).toBe(2)
    expect(live.getSnapshot()).toBe(snapB)
    expect(storeA.listenerCount()).toBe(0)
    expect(storeB.listenerCount()).toBe(1)

    storeA.push({ nodes: { values: () => [] } })
    expect(notifications).toBe(2)

    storeB.push(snapB2)
    expect(notifications).toBe(3)
    expect(live.getSnapshot()).toBe(snapB2)

    unsub()
    expect(idleCalls).toBe(1)
    expect(storeB.listenerCount()).toBe(0)
    expect(listListeners.size).toBe(0)
    expect(retainListeners.size).toBe(0)
  })
})
