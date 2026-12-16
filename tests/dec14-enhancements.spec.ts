import { describe, expect, it } from 'vitest'
import { computeMetricRingGeometry } from '../src/client/catalog/v3-helpers.ts'
import { StreamingExpressSession } from '../src/client/runtime/streaming.ts'
import { a2uiSurfaceNodeDefinition } from '../src/client/shell/turn-surfaces.ts'
import {
  enhanceAgyAsk,
  inspectCardQuality,
  migrateAgyRender,
  normalizeAgyExpress,
} from '../src/host/agy-compat.ts'
import { PendingAskRegistry, readAskArgs } from '../src/host/ask-tool.ts'
import { createGenerator, SurfaceSessions } from '../src/host/generator.ts'
import { sessionIdOf } from '../src/host/render-tool.ts'
import { Config } from '../src/index.ts'
import { computeAskUiToken } from '../src/shared/a2ui-message.ts'

describe('0.5.18-dec14.1 enhancements', () => {
  it('supports higherIsBetter auto tone on MetricRing', () => {
    expect(
      computeMetricRingGeometry({ value: 95, tone: 'auto', higherIsBetter: true }).resolvedTone,
    ).toBe('success')
    expect(
      computeMetricRingGeometry({ value: 75, tone: 'auto', higherIsBetter: true }).resolvedTone,
    ).toBe('warning')
    expect(
      computeMetricRingGeometry({ value: 50, tone: 'auto', higherIsBetter: true }).resolvedTone,
    ).toBe('danger')
    expect(computeMetricRingGeometry({ value: 95, tone: 'auto' }).resolvedTone).toBe('danger')
  })

  it('disables a2ui_ask timeout by default and parses askTimeoutDisabled config', () => {
    expect(readAskArgs({ ui: 'surface("x")\nroot = Text("ok")' }).timeout).toBe(-1)
    expect(Config.parse({ defaultEnabled: true, askTimeoutDisabled: true })).toEqual({
      defaultEnabled: true,
      askTimeoutDisabled: true,
    })
  })

  it('auto-normalizes common Express mistakes before compilation', () => {
    const raw = [
      'surface("fix_test")',
      'a = Accordion([{ title: "A", content: "详情" }])',
      't = Tabs([{ label: "页1", body: "内容" }])',
      's1 = Stat("延迟", "12ms", tone="success", trend="flat")',
      's2 = Stat("错误率", "5%", tone="error")',
      'c = Callout("提示", "内容", tone="error")',
      'root = Card(Column([a, t, s1, s2, c]))',
    ].join('\n')
    const normalized = normalizeAgyExpress(raw)
    expect(normalized).toContain('child: Text("详情")')
    expect(normalized).toContain('title: "页1"')
    expect(normalized).toContain('child: Text("内容")')
    expect(normalized).toContain('tone="success"')
    expect(normalized).toContain('trend="neutral"')
    expect(normalized).toContain('tone="danger"')
    expect(normalized).not.toContain('tone="error"')

    const sessions = new SurfaceSessions(createGenerator())
    const compiled = sessions.compile('norm-sess', normalized)
    expect(compiled.length).toBeGreaterThan(0)
  })

  it('recovers from duplicate surfaceId and reports card quality hints', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const renderTool = migrateAgyRender(sessions)
    const exec = { agent: { session: { id: 'dup-sess' } } }
    const ui = 'surface("same_id")\nroot = Card(Stat("状态", "正常"))'

    const first = await renderTool.execute({ ui }, exec)
    expect(first.status).toBe('rendered')
    expect(first.qualityHint).toContain('non-numeric Stat.value')

    const second = await renderTool.execute({ ui }, exec)
    expect(second.status).toBe('rendered')
    expect(second.surfaceIds).toEqual(['same_id'])

    const cleanHint = inspectCardQuality(
      [
        {
          version: '1.0',
          createSurface: {
            surfaceId: 'ok',
            catalogId: 'https://dsh-a2ui.local/specification/v1_0/catalogs/dsh/catalog.json',
            components: [{ id: 'root', component: 'Stat', label: 'P95', value: '142ms' }],
          },
        } as never,
      ],
      'answer',
    )
    expect(cleanHint).toBeNull()
  })

  it('imports valid AGY dock snapshots and rejects unsafe payloads', async () => {
    const sessions = new SurfaceSessions(createGenerator())
    const renderTool = migrateAgyRender(sessions)
    const exec = { agent: { session: { id: 'agy-dock-sess' } } }

    const snapshot = JSON.stringify({
      version: 1,
      lastDock: {
        title: 'Imported Dock',
        messages: [
          {
            version: '1.0',
            createSurface: {
              surfaceId: 'dock_1',
              components: [{ id: 'root', component: 'Text', text: 'hello' }],
            },
          },
        ],
      },
    })
    const res = await renderTool.execute({ placement: 'dock', ui: `restore-agy:${snapshot}` }, exec)
    expect(res.placement).toBe('dock')
    expect(res.title).toBe('Imported Dock')
    expect(res.surfaceIds).toEqual(['dock_1'])

    const xssSnapshot = JSON.stringify({
      version: 1,
      lastDock: {
        messages: [
          {
            version: '1.0',
            createSurface: {
              surfaceId: 'bad_1',
              components: [{ id: 'root', component: 'Text', text: 'javascript:alert(1)' }],
            },
          },
        ],
      },
    })
    await expect(
      renderTool.execute({ placement: 'dock', ui: `restore-agy:${xssSnapshot}` }, exec),
    ).rejects.toThrow(/Invalid or unsupported AGY dock snapshot/)
  })

  it('projects tool/ptc-dispatch a2ui_render results in conversation timeline', () => {
    const ptcEvent = {
      type: 'tool/ptc-dispatch',
      seq: 42,
      data: {
        name: 'a2ui_render',
        subCallId: 'sub_call_1',
        isError: false,
        meta: {
          kind: 'dsh-a2ui',
          version: 1,
          title: 'PTC Card',
          placement: 'answer',
          surfaceIds: ['ptc_s1'],
          messages: [{ version: '1.0', createSurface: { surfaceId: 'ptc_s1', components: [] } }],
        },
      },
    }
    expect(a2uiSurfaceNodeDefinition.match(ptcEvent)).toEqual({ id: 'sub_call_1', role: 'start' })
    const started = a2uiSurfaceNodeDefinition.start(undefined, {
      event: ptcEvent,
      location: { turn: { turn: 3 } },
    })
    expect(started.isRenderTool).toBe(true)
    expect(started.settled?.callId).toBe('sub_call_1')
    expect(started.settled?.title).toBe('PTC Card')
  })

  it('wraps a2ui_ask with Express normalization and indefinite wait when askTimeoutDisabled=true', () => {
    const sessions = new SurfaceSessions(createGenerator())
    const asks = new PendingAskRegistry()
    const tool = enhanceAgyAsk(sessions, asks, true)
    expect(tool.name).toBe('a2ui_ask')
    expect(tool.description).toContain('ApprovalCard')
  })

  it('preserves valid Callout tone="neutral" and settles enhanceAgyAsk using raw client UI token after normalization', async () => {
    const neutralUi = [
      'surface("callout_neutral_ask")',
      'c = Callout("当前所处阶段", "宽屏阶段", tone="neutral")',
      'root = Card(Column([c, Button(Text("确认"), variant="primary", action=Event("confirm"))]))',
    ].join('\n')
    expect(normalizeAgyExpress(neutralUi)).toBe(neutralUi)

    const aliasedUi = [
      'surface("aliased_ask")',
      'a = Accordion([{ title: "详情", content: "内容说明" }])',
      't = Tabs([{ label: "页1", body: "页1内容" }])',
      'c = Callout("告警", "需确认", tone="error")',
      'root = Card(Column([a, t, c, Button(Text("继续"), variant="primary", action=Event("go"))]))',
    ].join('\n')
    const normalizedUi = normalizeAgyExpress(aliasedUi)
    expect(normalizedUi).not.toBe(aliasedUi)
    const rawToken = computeAskUiToken(aliasedUi)
    const normToken = computeAskUiToken(normalizedUi)
    expect(rawToken).not.toBe(normToken)

    const sessions = new SurfaceSessions(createGenerator())
    const asks = new PendingAskRegistry()
    const tool = enhanceAgyAsk(sessions, asks, true)

    const exec1 = { callId: 'call_raw_submit', agent: { id: 'sess-ask-norm' } }
    const pending1 = tool.execute({ ui: aliasedUi, title: '别名提交测试' }, exec1)
    await Promise.resolve()
    expect(asks.hasPending('sess-ask-norm', 'call_raw_submit')).toBe(true)
    expect(
      asks.settle('sess-ask-norm', {
        callId: 'call_raw_submit',
        token: 'wrong_token',
        action: 'go',
      }),
    ).toBe(false)
    expect(
      asks.settle('sess-ask-norm', {
        callId: 'call_raw_submit',
        token: rawToken,
        action: 'go',
        surfaceId: 'aliased_ask',
      }),
    ).toBe(true)
    const res1 = await pending1
    expect(res1.status).toBe('answered')
    expect(res1.action).toBe('go')

    const exec2 = { callId: 'call_raw_skip', agent: { id: 'sess-ask-norm' } }
    const pending2 = tool.execute({ ui: aliasedUi, title: '别名跳过测试' }, exec2)
    await Promise.resolve()
    expect(
      asks.settle('sess-ask-norm', {
        callId: 'call_raw_skip',
        token: rawToken,
        skipped: true,
      }),
    ).toBe(true)
    const res2 = await pending2
    expect(res2.status).toBe('skipped')

    const streamSnap = new StreamingExpressSession().advance(aliasedUi, true)
    expect(streamSnap.error).toBeNull()
    expect(streamSnap.surfaceIds).toEqual(['aliased_ask'])
    expect(streamSnap.messages.length).toBeGreaterThan(0)

    expect(sessionIdOf({ agent: { id: 'sess-direct-id' } })).toBe('sess-direct-id')
  })
})
