import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { enhanceAgyAsk, migrateAgyRender } from './host/agy-compat.ts'
import { PendingAskRegistry } from './host/ask-tool.ts'
import { createGenerator, RENDER_TOOL, SurfaceSessions } from './host/generator.ts'
import { DOMAIN_SKILL_META, SKILL_DOMAINS, type SkillDomain } from './host/prompt-compact.ts'
import { isSubagentCall, sessionIdOf, type ToolExec } from './host/render-tool.ts'
import { A2UI_LIMITS, ANSWER_COMMAND, TIER_COMMAND } from './shared/catalog-schema.ts'
import { HOST_MESSAGES, resolveHostLocale } from './shared/i18n.ts'
import type { AskAnswerInput } from './shared/wire-types.ts'

export type { SkillDomain }
export { ANSWER_COMMAND, DOMAIN_SKILL_META, SKILL_DOMAINS, TIER_COMMAND }

export const name = 'dsh-genui-a2ui'
export const inject: string[] = []

export interface Config {
  readonly defaultEnabled?: boolean | undefined
  readonly askTimeoutDisabled?: boolean | undefined
  readonly stateFile?: string | null | undefined
}

export const Config = z
  .object({
    defaultEnabled: z
      .boolean()
      .optional()
      .describe('Enable A2UI generative surfaces by default in new sessions'),
    askTimeoutDisabled: z
      .boolean()
      .optional()
      .describe(
        'Disable timeout on a2ui_ask confirmation cards so they wait indefinitely (default true)',
      ),
    stateFile: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Optional JSON file path to persist /a2ui on|off across Host restarts (null disables)',
      ),
  })
  .default({})

function resolveDefaultStateFile(explicit: string | null | undefined): string | null {
  if (explicit === null) return null
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit
  if (process.env.VITEST) return null
  try {
    const dshDir = join(homedir(), '.dsh')
    return existsSync(dshDir) ? join(dshDir, 'dsh-genui-a2ui-state.json') : null
  } catch {
    return null
  }
}

export function readPersistedEnabled(stateFile: string | null): boolean | undefined {
  if (!stateFile) return undefined
  try {
    let target = stateFile
    if (!existsSync(target) && target.endsWith('dsh-genui-a2ui-state.json')) {
      const legacy = join(dirname(target), 'dsh-a2ui-state.json')
      if (existsSync(legacy)) target = legacy
    }
    if (!existsSync(target)) return undefined
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as { defaultEnabled?: unknown }
    return typeof parsed?.defaultEnabled === 'boolean' ? parsed.defaultEnabled : undefined
  } catch {
    return undefined
  }
}

const warnedStateFiles = new Set<string>()

export function writePersistedEnabled(
  stateFile: string | null,
  enabled: boolean,
  onWarn?: (message: string, err: unknown) => void,
): boolean {
  if (!stateFile) return false
  try {
    mkdirSync(dirname(stateFile), { recursive: true })
    writeFileSync(
      stateFile,
      JSON.stringify({ defaultEnabled: enabled, updatedAt: new Date().toISOString() }, null, 2),
      'utf8',
    )
    return true
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (code !== 'ENOENT' && !warnedStateFiles.has(stateFile)) {
      warnedStateFiles.add(stateFile)
      const message = `[dsh-genui-a2ui] Failed to persist A2UI switch state to "${stateFile}"`
      if (onWarn) {
        onWarn(message, err)
      } else {
        console.warn(message, err)
      }
    }
    return false
  }
}

interface ToolsService {
  register(
    definition: unknown,
    options?: { when?: (ctx: { agent?: ToolExec['agent'] }) => boolean },
  ): () => void
  get?(name: string, scope?: unknown, toolSet?: unknown): unknown
}
interface PromptAssembleContext {
  readonly scope?: unknown
  readonly toolSet?: unknown
}
interface SystemPromptService {
  section(definition: {
    readonly name: string
    readonly order: number
    readonly interpolate?: boolean
    readonly text: string | ((context: PromptAssembleContext) => string)
  }): () => void
}
interface SkillLookupContext {
  readonly cwd?: string | undefined
  readonly signal?: AbortSignal | undefined
  readonly scope?: unknown
}
interface SkillInvocationPolicy {
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}
interface SkillCandidate {
  readonly name: string
  readonly description: string
  readonly invocation: SkillInvocationPolicy
  readonly source: 'bundled'
  readonly provider: string
  readonly rank: number
  readonly locator: string
}
interface SkillDefinition {
  readonly name: string
  readonly description: string
  readonly invocation: SkillInvocationPolicy
  readonly source: 'bundled'
  readonly provider: string
  readonly content: string
}
interface SkillProviderControl {
  readonly signal: AbortSignal
  readonly invalidate: () => void
}
interface SkillProvider {
  readonly name: string
  readonly list: (options: SkillLookupContext) => Promise<readonly SkillCandidate[]>
  readonly get: (
    candidate: SkillCandidate,
    options: SkillLookupContext,
  ) => Promise<SkillDefinition | undefined>
}
interface SkillsService {
  registerProvider?(create: (control: SkillProviderControl) => SkillProvider): () => void
  register(skill: {
    readonly name: string
    readonly description: string
    readonly content: string
    readonly source: 'bundled'
  }): () => void
}
interface CommandInvocation {
  readonly agent?: ToolExec['agent']
  readonly rawInput: string
}
interface CommandResult {
  readonly kind: 'success' | 'error'
  readonly text?: string
}
interface CommandsService {
  register(definition: {
    readonly name: string
    readonly description: string
    readonly input?: { readonly hint: string; readonly attachments?: boolean }
    readonly recordInput?: boolean
    readonly handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
  }): () => void
}

export const SYSTEM_PROMPT_SECTION_NAME = 'tool:a2ui'
export const SYSTEM_PROMPT_SECTION_ORDER = 9200

export const SKILL_NAME = DOMAIN_SKILL_META.core.name
export const DOMAIN_SKILL_NAMES = [
  DOMAIN_SKILL_META.core.name,
  DOMAIN_SKILL_META.analytics.name,
  DOMAIN_SKILL_META.devops.name,
  DOMAIN_SKILL_META.forms.name,
] as const
export const SKILL_DESCRIPTION = DOMAIN_SKILL_META.core.description

export const FAST_PATH_EXAMPLE = [
  'surface("overview")',
  '$/series = [{ stage: "P1", high: 18, low: 6 }, { stage: "P2", high: 12, low: 1 }, { stage: "P3", high: 5, low: -4 }]',
  'kpis = Row([Stat("区间峰值", "18", delta="+6", trend="up", caption="阶段一", weight=1), Stat("区间均值", "8.2", trend="neutral", caption="全周期", weight=1), Stat("关键阈值", "-4", trend="down", caption="阶段三", weight=1)])',
  'specs = KeyValue({ "统计口径": "常年基准均值", "关键节点": "P2 切换期" }, columns=2)',
  'root = Card(Column([kpis, Chart("line", $/series, title="分段走势对比", xField="stage", yField=["high", "low"], height=220), specs, Callout("口径说明与关键提示", "未接入实时数据源时仅展示统计基准参考，请结合最新实况判断。", tone="info")]))',
].join('\n')

export const A2UI_SYSTEM_GUIDANCE = [
  '# Structured Visual Presentation (`a2ui_render` & `a2ui_ask`)',
  '',
  '# A2UI 视觉交互规范（优先结构化呈现 · 拒绝模板化）',
  '',
  '当 `a2ui_render` / `a2ui_ask` 可用且已开启时，**除极简短答外，默认优先用与信息形态精准匹配的 A2UI 卡片呈现**，配合大白话与类比，避免向用户输出大段难扫读的 Markdown 文字墙或宽表格（无需等用户要求“画图”或“A2UI”；用户指定的格式优先）。',
  '',
  '1. **触发门禁（极窄纯文本豁免 + 防文字墙必触发）**：',
  '   - **仅以下 3 类极窄场景直接用 Markdown（不调 A2UI）**：① 简短直答/闲聊确认/简短交付（约 ≤5 行且无对比、无多维数据）；② 单点查值（单个会话 ID、联系方式、文件位置、单条命令）；③ 用户明确要求一段可直接复制的原文文案或独立代码片段（勿仅为包一层 `Code(...)` 而出卡）。',
  '   - **满足以下任一条件，必须主动调用形态匹配的 A2UI**：① 需用户决策/审批/勾选或确认执行（`/plan`、风险门禁、方案选型、多维参数、**给出配置/代码方案后询问是否确认落盘或选档**）；② 多方案对比或权衡（**禁再手画 Markdown 对比表** → 用 `Comparison`/`Matrix`）；③ ≥2 组真实量化指标、趋势分布、排障链路或 0ms `Slider+calc()` 测算；④ 强结构可视化（见下表）或预计超过 ~600 字的多节结构化分析/方案报告/任务收尾汇报。',
  '   - **混合内容从高原则**：同一回复若兼含“原因分析 + 对比/数据/决策”，**整体走 A2UI**（用 `KeyValue`/`Timeline`/`Accordion` 承接根因，`Comparison`/`CheckCard` 承接决策），禁止因前半段含解释而一票否决 A2UI。',
  '   - **对话内优先与如实标注**：除非用户明确要求落盘独立 `.html` 文件，计算器/仿真器/看板一律走 `a2ui_render` 内联呈现；无实时数据时仅用已证实数据或公开基准并显式标注口径，严禁编造实时读数或声称未执行操作。',
  '',
  '2. **反模式红线（打破 `Stat + Table + CheckCard` 反射）**：',
  '   - **`Stat` 仅放真实数值/比率/时长/公式**（含 `calc()`），**禁放**状态词、比喻或名称（如“正常”“低风险”“项目群”）→ 改用 `EntityHeader`/`KeyValue`/`Badge`/`Callout`。',
  '   - **`Table` 仅放同构纯标量短记录，单格 ≤30 字**（禁嵌 `Badge`/`Button`），优先用静态 `columns` 的 `format="badge"|"bar"|"delta"|"sparkline"|"code"`；**禁塞**长段说明、因果或配置改动 → 改用 `Accordion`/`KeyValue`/`Timeline`/`DiffView`。',
  '   - **交互确认边界（禁纯文本询问，也禁纯问答硬塞 `CheckCard`）**：① **纯只读问答 / 查询 / 无后续动作的已完成交付**：禁止在 `a2ui_render` 末尾硬塞空泛的「下一步要我做什么？」`CheckCard`；② **只要给出了具体可执行方案并在结尾询问是否确认执行/落盘或选择档位**（改配置、改代码、选方案等）：**严禁**仅用 `a2ui_render` 展示并在正文让用户手打回复，必须改用 **`a2ui_ask`**（内嵌 `ApprovalCard` / `CheckCard` / `Button(..., action=Event(...))`），让用户一键点击确认或选档。多选可组合项绑 `value=$/sel, multiple=true`（不传 `action`）+ 确认按钮；互斥单选才传 `action=Event(...)`。',
  '   - **单卡预算与副屏不打扰**：内联卡保持精炼（建议 1～2 个互补视图或紧凑分组，禁无节制堆砌）；**禁止**因内容偏长或有多个 Tab 就擅自传 `placement="dock"` 弹出固定工作台。',
  '   - **A2UI 媒体轻量化**：禁止在单张 `a2ui_render`/`a2ui_ask` 卡片内嵌入多张未压缩的大尺寸 PNG（多 MB base64 易卡顿）；A2UI 卡片承接轻量指标/对比表/决策交互，大尺寸截图直接通过 Markdown 展示。',
  '   - **`/plan` 审批**：走 `a2ui_ask`，仅真实数值放 `Stat`（风险放 `ApprovalCard.severity`/`Callout`），变动结构按形态选下表组件；单门禁用 `ApprovalCard`（可配 `Checklist`），多选范围用 `CheckCard(..., multiple=true)` + 双按钮。',
  '',
  '3. **信息形态 → 最佳组件路由（先选对组件，再写代码）**：',
  '   | 信息形态 | 首选组件（勿套 `Stat+Table`） |',
  '   |---|---|',
  '   | 实体摘要 / 键值规格 | `EntityHeader` · `KeyValue(items, columns=2, bordered=...)` |',
  '   | 方案对比 / 热力权限矩阵 | `Comparison(options, rows, action=...)` · `Matrix(rows, columns, values)` |',
  '   | 趋势分布 / 瀑布 / 测算 | `Chart(kind, data, xField=..., yField=..., height=260)`（26 类勿只用 `bar`：`line`/`area`/`waterfall`/`combo`/`dumbbell`/`bullet`/`pie` 等）· `Slider`+`calc()` |',
  '   | SLO 环 / 节点健康占比 | `MetricRing(label, value, tone="auto", higherIsBetter=...)` · `Tracker(data, mode=...)`（`uptime`/`category`） |',
  '   | 排障时间线 / 阶段步骤 | `Timeline(items)`（静态字面量）· `Steps(items, direction=...)` |',
  '   | 拓扑 / 目录或耗时树 | `Mermaid(code)`（走 `a2ui_render`）· `ServiceGraph(nodes, edges)` · `FileTree(items)` · `Tree(nodes)` |',
  '   | 代码 / Diff / 分级日志 | `DiffView(before, after, language=...)` · `Code(code, language=...)` · `LogViewer(entries)` |',
  '   | 长规格折叠 / 研究出处 | `Accordion(items)`（静态字面量）· `SourceList(items)` |',
  '   | 风险门禁 / 预检 / 回执 | `ApprovalCard(title, severity=..., impacts=..., approveAction=...)` · `Checklist(items, value=...)` · `Result(status, title)` |',
  '',
  '4. **落位与铁律**：',
  '   - `a2ui_render` 默认 `placement="answer"` 内联卡（涵盖全部 64 组件、26 类 ECharts 6、Mermaid 及 `Slider`+`Chart`）；`a2ui_ask` 阻塞决策与方案落盘确认；`placement="dock"` **仅在用户明确要求固定工作台/侧边栏时使用**（日常问答、指南、多 Tab 汇总一律用 `placement="answer"`）。工具均只读渲染不改文件，分析/评审/Plan 模式均可用；渲染失败、关闭或用户看不到卡片时直接给完整 Markdown 内容。',
  '   - **极简正文 + 末位收尾防折叠**：卡片成功后正文仅 **1～2 句**（大白话直给核心结论，不复述卡片数值/表格、不附 `<details>`）；每次任务汇报结束时，`a2ui_*` 须为本轮**最后一次工具调用**（先完成所有查证与表情选择，最后渲染 A2UI 卡片收尾）。',
  '',
  '## Fast-Path A2UI Express Micro-Grammar (1-step `a2ui_render` — no skill load needed for cards or calculators)',
  'Pass raw A2UI Express in `ui` (NO `<a2ui>` tags, NO markdown fences). Start with `surface("snake_id")` (`surface("snake_id", update=true)` to update in place) and assign `root = Card(...)`:',
  '- **State vs Reactive Formulas**: store mutable literal state in `$/paths` (`$/wan = 100`, `$/mode = "benxi"`, `$/auto = true`); assign ALL derived formulas (`calc`/`cond`) to **plain local variables WITHOUT `$/`** (`v = { w: $/wan, y: $/years, r: $/rate }`, `pmt = calc("pmt(r/1200, y*12, w*10000)", v, decimals=2)`) — NEVER write `$/x = calc(...)` or `$/x = cond(...)`. Compute each metric directly from `$/paths` in one `calc()` (max call depth 5; multi-tier advice use `tier = calc(...)` + `lookup(tier, { "0": "...", "1": "..." })`).',
  '- **防报错红线（Strict Express Syntax Guards）**: (1) **NO `+`, `*`, `/`, backticks, `obj.prop`, or `arr[0]`** outside `calc()`; (2) named component args MUST use `=` (`status="healthy"`), NEVER `:` (`:` is ONLY for `{ k: v }`); (3) actions (`action`, `approveAction`, `rejectAction`) MUST use `Event("name", { ... })`; (4) `Callout` `tone` 仅 `"info"|"success"|"warning"|"danger"`（禁 `"default"`/`"error"`）；`Stat` 仅接受 `label, value, delta, trend, spark, caption, weight`（无 `tone` 属性，`trend` 仅 `"up"|"down"|"neutral"`，禁 `"flat"`）；`Table.columns`（必含 `{ key, label }`）、`Timeline.items`（status: `"info"|"success"|"warning"|"danger"|"pending"`）、`Accordion.items`（必含 `{ title, child: Text("...") }`，禁写 `content`）、`Tabs.tabs`（必含 `{ title, child }`）、`ChoicePicker.options` 须为**静态字面量数组**（禁绑 `$/path`）；`weight=1` 仅放 `Row`/`Column` 直接子项。',
  '- Layout: `Card(child)` | `Column([c1, ...])` | `Row([c1, ...], justify?="spaceBetween"|"start"|"end"|"center", align?="stretch"|"center"|"start"|"end")` | `Grid([c1, ...], columns?=3, gap?="sm"|"md"|"lg")` | `Tabs([{ title, child }, ...])` | `Accordion([{ title, subtitle?, badge?, open?=false, child }, ...], multiple?=false)` | `Divider()`',
  '- Controls: `NumberInput(label, $/num, min?, max?, step?=1, unit?, prefix?)` | `RangeSlider(label?, min, max, $/start, $/end, step?=1, prefix?, unit?)` | `MultiSelect(label, options, value=$/strList, placeholder?, searchable?=true)` | `DateRange(label, start=$/start, end=$/end, presets?=true)` | `TreeSelect(label, nodes, value=$/str, placeholder?)` | `CheckCard(label?, options, value?=$/val, multiple?=false, columns?=3, action?)` | `Rating(label?, $/val, max?=5)` | `SortableList($/items, title?)` | `KvEditor($/entries, title?)` | `ImageCompare(beforeUrl, afterUrl, beforeLabel?, afterLabel?, title?)` | `Segmented(label, options, value=$/str)` | `Select(label, options, value=$/str, placeholder?)` | `Switch(label, $/bool, description?)` | `Slider(label, min, max, $/val, steps?)` | `ChoicePicker(label?, variant?="mutuallyExclusive"|"multipleSelection", options, value=$/selectedList, displayStyle?="checkbox"|"chips")` | `Button(Text("..."), variant?="primary"|"default"|"danger", action=Event(...))`',
  '- Metrics, Entities, Charts & Ops: `Text(text, variant?="body"|"caption"|"h1".."h5")` | `Badge(label, tone?)` | `AnnotationText(text, annotations, title?)` | `EntityHeader(title, subtitle?, status?, statusLabel?, badge?, tags?, metrics?)` | `Stat(label, value, delta?, trend?, spark?, caption?, weight?)` | `MetricRing(label, value, max?=100, unit?, sublabel?, tone?="auto", size?=88, weight?)` | `Tracker(data, title?, summary?, mode?="uptime"|"category")` | `KeyValue(items, title?, columns?=2, bordered?=false, copyable?=false)` | `Chart(kind, data, title?, xField?, yField?, y2Field?, seriesField?, sizeField?, stacked?, horizontal?, height?=260)` | `ServiceGraph(nodes, edges?, title?, direction?="LR"|"TB")` | `Mermaid(code, title?, caption?)` | `Comparison(options, rows, title?, action?)` | `Matrix(rows, columns, values, title?, cornerLabel?, unit?)` | `Table(rows, columns?, title?, searchable?=false, pageSize?=10, stickyFirstColumn?=false)` | `Kanban(columns, title?)` | `Schedule(items, title?)` | `Terminal(commands, title?)` | `ApiEndpoint(method, path, summary?, status?, latency?)` | `ApprovalCard(title, summary?, severity?="high", impacts?, confirmLabel?, approveAction?, rejectAction?)` | `Checklist(items, value?=$/checked, title?, showProgress?=true)` | `Result(status, title, subtitle?, meta?)` | `LogViewer(entries, title?)` | `Timeline([{ time?, title, description?, actor?, status?, tag?, detail?, child? }, ...], title?)` | `Steps(items, current?, direction?="vertical"|"horizontal", title?)` | `DiffView(before?, after?, title?, language?, mode?="unified"|"split", files?)` | `Tree(nodes, title?)` | `FileTree(items, title?)` | `JsonTree(data, title?)` | `SourceList(items, title?)` | `Callout(title, message?, tone?="info"|"success"|"warning"|"danger", collapsible?=false, child?)` | `Progress(value, max?=100, label?, tone?)` | `Code(code, language?="text", lineNumbers?=false, title?)`',
  '- **0-Latency Formula**: `calc(expr, vars, decimals?)` supports `+ - * / ^ % ( ) ? : == != < <= > >= && ||` + `pow, sqrt, exp, log, ln, log10, abs, min, max, clamp, round, floor, ceil, sin, cos, tan, pmt(ratePerPeriod, nper, pv)`; plus `cond`, `lookup`, `concat`, `eq`, `gt`, `lt`, `includes`, `not`, `and`, `or`, `sum`, `avg`, `min`, `max`, `count`, `formatNumber`, `formatCurrency`, `formatDate`, `formatString`, `pluralize`.',
  '- **多形态示例（按信息形态选用，勿千篇一律）**：',
  '  - 示例 A（排障规格+时间线）：',
  '```',
  'surface("trace_diag")',
  '$/m = [{ label: "主机", value: "r5c-edge", mono: true }, { label: "耗时", value: "65.9s", tone: "danger" }]',
  'root = Card(Column([KeyValue($/m, title="概览", columns=2), Timeline([{ time: "16:51:07", title: "队列阻塞", status: "warning", tag: "+42s" }, { time: "16:51:49", title: "推理完成", status: "success", tag: "+23.9s" }], title="链路")]))',
  '```',
  '  - 示例 B（方案对比 `Comparison`）：',
  '```',
  'surface("plan_cmp")',
  '$/o = [{ key: "a", title: "A · 本地缓存", badge: "推荐", recommended: true }, { key: "b", title: "B · 直连远端" }]',
  '$/r = [{ label: "延迟", values: { a: "ok:120ms", b: "warn:1.8s" } }, { label: "离线", values: { a: "ok:支持", b: "no:不支持" } }]',
  'root = Card(Comparison($/o, $/r, title="方案对比", action=Event("adopt")))',
  '```',
  '  - 示例 C（量化监控 `MetricRing`+`Chart("line")`+`Tracker`）：',
  '```',
  'surface("health_viz")',
  '$/d = [{ x: "D1", ms: 180 }, { x: "D2", ms: 240 }, { x: "D3", ms: 145 }]',
  '$/s = [{ label: "n1", status: "ok" }, { label: "n2", status: "warning", note: "重试2次" }, { label: "n3", status: "ok" }]',
  'root = Card(Column([Row([MetricRing("成功率", 99.2, unit="%", tone="auto", weight=1), MetricRing("内存", 74, sublabel="23.7/32G", tone="auto", weight=1)]), Chart("line", $/d, title="P95(ms)", xField="x", yField="ms", height=180), Tracker($/s, title="节点", summary="2/3 健康")]))',
  '```',
  '  - 示例 D（`a2ui_ask` 审批：单门禁 `ApprovalCard` / 多选 `CheckCard`+双按钮）：',
  '```',
  'surface("multi_fix")',
  '$/sel = ["f1", "f2"]',
  'root = Card(Column([CheckCard(label="勾选执行项：", options=[{ value: "f1", title: "1. 修复代理", recommended: true }, { value: "f2", title: "2. 守护进程" }], value=$/sel, multiple=true, columns=2), Row([Button(Text("执行所选"), variant="primary", action=Event("apply", { items: $/sel })), Button(Text("一键全部"), variant="default", action=Event("apply_all"))])]))',
  '```',
  '- **Scoped Skills (按需加载)**: `a2ui` (核心语法/24组件/`?check`/`a2ui_ask`), `a2ui-analytics` (26类 Chart/ProTable/MetricRing/Tracker/Comparison/Matrix/Mermaid), `a2ui-devops` (ServiceGraph/DiffView/Checklist/Terminal/ApiEndpoint/ApprovalCard/LogViewer/Timeline), `a2ui-forms` (NumberInput/RangeSlider/MultiSelect/DateRange/TreeSelect/CheckCard/Rating/SortableList/KvEditor/ImageCompare).',
].join('\n')

export const GOLDEN_DASHBOARD_EXAMPLE = [
  'surface("overview")',
  '$/rows = [{ mod: "core", kb: 480, pass: 100 }, { mod: "chart", kb: 620, pass: 98.5 }]',
  'kpis = Row([Stat("总包体 (KB)", formatNumber(value=sum(items=$/rows, field="kb")), weight=1), Stat("均值通过率", formatNumber(value=avg(items=$/rows, field="pass")), weight=1)])',
  'tabs = Tabs([{ title: "体积分布", child: Chart("bar", $/rows, xField="mod", yField="kb", height=220) }, { title: "明细表", child: Table($/rows, searchable=true) }])',
  'root = Card(Column([kpis, tabs]))',
].join('\n')

export const GOLDEN_CALCULATOR_EXAMPLE = [
  'surface("loan_calc")',
  '$/wan = 100',
  '$/years = 30',
  '$/rate = 3.85',
  '$/mode = ["benxi"]',
  'v = { w: $/wan, y: $/years, r: $/rate }',
  'pmtBenxi = calc("w * 10000 * (r/1200) * (1 + r/1200)^(y*12) / ((1 + r/1200)^(y*12) - 1)", v, decimals=2)',
  'pmtBenjinFirst = calc("w * 10000 / (y * 12) + w * 10000 * (r / 1200)", v, decimals=2)',
  'monthly = cond(eq($/mode, "benxi"), pmtBenxi, pmtBenjinFirst)',
  'interestWan = cond(eq($/mode, "benxi"), calc("(pmt(r/1200, y*12, w*10000) * y * 12 - w * 10000) / 10000", v, decimals=2), calc("w * (r / 1200) * (y * 12 + 1) / 2", v, decimals=2))',
  'totalWan = calc("w + i", { w: $/wan, i: interestWan }, decimals=2)',
  'breakdown = [{ item: "贷款本金", wan: $/wan }, { item: "累计利息", wan: interestWan }]',
  'root = Card(Column([',
  '  ChoicePicker(label="还款方式", options=[{ value: "benxi", label: "等额本息" }, { value: "benjin", label: "等额本金" }], value=$/mode, variant="mutuallyExclusive", displayStyle="chips"),',
  '  Slider("贷款本金（万元）", 20, 500, $/wan, steps=96),',
  '  Slider("贷款年限（年）", 5, 30, $/years, steps=25),',
  '  Slider("年化利率（%）", 2.5, 5.5, $/rate, steps=60),',
  '  Row([Stat(cond(eq($/mode, "benxi"), "每月月供", "首月月供"), formatCurrency(monthly, "CNY", 2), weight=1), Stat("累计利息（万）", interestWan, weight=1), Stat("还款总额（万）", totalWan, weight=1)]),',
  '  Chart("bar", breakdown, title="本息构成（万元）", xField="item", yField="wan", height=180)',
  ']))',
].join('\n')

export const GOLDEN_ASK_EXAMPLE = [
  'surface("confirm_change")',
  '$/before = "replicas: 2\\nstrategy: RollingUpdate"',
  '$/after = "replicas: 4\\nstrategy: Canary"',
  '$/autoRollback = true',
  'root = Card(Column([',
  '  Callout("即将更新部署配置，请确认差异与回滚策略", tone="warning"),',
  '  DiffView($/before, $/after, title="deployment.yaml", language="yaml"),',
  '  CheckBox("健康检查失败时自动回滚", $/autoRollback),',
  '  Row([Button(Text("确认并继续"), variant="primary", action=Event("apply_deploy", { autoRollback: $/autoRollback }))], justify="end")',
  ']))',
].join('\n')

export const GOLDEN_VALIDATED_FORM_EXAMPLE = [
  'surface("quota_apply")',
  '$/service = ""',
  '$/ownerEmail = ""',
  '$/qps = 500',
  '$/agreed = false',
  'root = Card(Column([',
  '  TextField("服务标识", $/service, placeholder="例如 order-gateway", ?required("请输入服务标识"), ?regex("^[a-z0-9-]{3,32}$", "仅限 3-32 位小写字母、数字或连字符")),',
  '  TextField("负责人邮箱", $/ownerEmail, placeholder="name@example.com", ?required("请输入负责人邮箱"), ?email("邮箱格式不正确")),',
  '  Slider("申请峰值 QPS", 100, 5000, $/qps, steps=49, ?numeric(200, 3000, "自助审批范围为 200–3000 QPS")),',
  '  CheckBox("我已完成压测并确认回滚预案", $/agreed, ?required("提交前请勾选确认项")),',
  '  Row([Button(Text("提交配额申请"), variant="primary", action=Event("submit_quota", { service: $/service, ownerEmail: $/ownerEmail, qps: $/qps }), ?required($/service, "请填写服务标识"), ?regex($/service, "^[a-z0-9-]{3,32}$", "服务标识格式有误"), ?email($/ownerEmail, "请填写有效邮箱"), ?numeric($/qps, 200, 3000, "QPS 超出自助审批范围"), ?required($/agreed, "请勾选确认项"))], justify="end")',
  ']))',
].join('\n')

const AGY_SKILL_PREFIX = [
  '仅在用户开启且工具可用时使用，优先遵守用户指定格式。短答、单点查值、原文复制用 Markdown；多指标、方案权衡、长报告优先结构化。默认 placement="answer"，仅用户明确要求固定工作台时使用 placement="dock"，不能因篇幅或多 Tab 自动弹出。只读问答和完成回执不追加空泛确认；具体执行/落盘/选档需确认时使用 a2ui_ask，不能用展示卡加纯文字询问。多选 CheckCard 绑定状态，单独按钮提交。Stat 只放数值，Table 只放短标量。按用户语言填写标题和标签。渲染失败、关闭或用户看不到卡片时直接给完整 Markdown 内容。',
  '信息形态 → 最佳组件路由（先选对组件，再写代码）**：',
  '   | 信息形态 | 首选组件（勿套 `Stat+Table`） |',
  '   |---|---|',
  '   | 实体摘要 / 键值规格 | `EntityHeader` · `KeyValue(items, columns=2, bordered=...)` |',
  '   | 方案对比 / 热力权限矩阵 | `Comparison(options, rows, action=...)` · `Matrix(rows, columns, values)` |',
  '   | 趋势分布 / 瀑布 / 测算 | `Chart(kind, data, xField=..., yField=..., height=260)`（26 类勿只用 `bar`：`line`/`area`/`waterfall`/`combo`/`dumbbell`/`bullet`/`pie`）· `Slider`+`calc()` |',
  '   | SLO 环 / 节点健康占比 | `MetricRing(label, value, tone="auto", higherIsBetter=...)` · `Tracker(data, mode=...)`（`uptime`/`category`） |',
  '   | 排障时间线 / 阶段步骤 | `Timeline(items)`（静态字面量）· `Steps(items, direction=...)` |',
  '   | 拓扑 / 目录或耗时树 | `Mermaid(code)`· `ServiceGraph(nodes, edges)` · `FileTree(items)` · `Tree(nodes)` |',
  '   | 代码 / Diff / 分级日志 | `DiffView(before, after, language=...)` · `Code(code, language=...)` · `LogViewer(entries)` |',
  '   | 长规格折叠 / 研究出处 | `Accordion(items)`（静态字面量）· `SourceList(items)` |',
  '   | 风险门禁 / 预检 / 回执 | `ApprovalCard(title, severity=..., impacts=..., approveAction=...)` · `Checklist(items, value=...)` · `Result(status, title)` |',
  '',
  '',
].join('\n')

export const SKILL_PREAMBLE =
  AGY_SKILL_PREFIX +
  `# Interactive UI with A2UI (Core Grammar, Controls & Validation)

Placements & tools:
- \`a2ui_render\` (\`placement="answer"\` default | \`"dock"\` pinned progress bar refreshed via \`surface("id", update=true)\` | \`"inline"\` compact step card).
- \`a2ui_ask\`: blocking in-turn wizard/approval card with \`Button(..., action=Event(...))\`. For a simple 2-option text question, prefer the lightweight built-in \`ask_user_question\` tool instead.

Modality & safety rules:
- **Availability guard (\`/a2ui off\`)**: If \`a2ui_render\` and \`a2ui_ask\` are absent from your current tool declarations, A2UI is disabled — reply directly in concise Markdown and NEVER run shell commands or inspect plugin state to investigate why.
- Deliver calculators, simulators, and dashboards inline via \`a2ui_render\` unless the user explicitly asks to write a standalone \`.html\` file on disk.
- Store mutable literals in \`$/paths\` and assign reactive formulas to local variables WITHOUT \`$/\` (\`pmt = calc(...)\`); never assign \`fn(...)\` to a \`$/path\`.
- **\`Table\` cells are plain scalar text only**: never pass nested \`Badge\`/\`Button\`/\`Icon\` inside \`Table\` \`rows\` (use \`Comparison\` for badge matrices or emoji prefixes like \`"🟢 正常"\`).
- Uphold **Thin UI, Thick Agent**: use \`calc\` for closed-form scalar math; delegate iterative schedules or external queries to Agent actions via \`Event(...)\` + \`surface("id", update=true)\`.
- Mark illustrative data visibly; never fabricate live readings, claim unperformed actions, ask for secrets, or restate UI data in prose.

## Client Validation Rules (\`?check\`)

Attach zero-latency validation to input controls (\`TextField\`, \`NumberInput\`, \`MultiSelect\`, \`DateRange\`, \`TreeSelect\`, \`CheckCard\`, \`Select\`, \`Segmented\`, \`Switch\`, \`CheckBox\`, \`ChoicePicker\`, \`Slider\`, \`DateTimeInput\`) or \`Button\` (optional custom error message as final arg):
1. **On bound inputs** (bound \`$/path\` injected automatically; errors reveal on blur or submit): \`?required("...")\`, \`?email("...")\`, \`?regex("...", "...")\`, \`?length(min, max, "...")\`, \`?numeric(min, max, "...")\`.
2. **On \`Button\` (submit gate)**: pass target \`$/path\` as first arg to disable until valid, e.g. \`?required($/name, "...")\`, \`?email($/email, "...")\`.

## Canonical Composition Examples

Example 1 — Reactive Dashboard + Chart + Plain-Text Table (\`a2ui_render\`):
\`\`\`
${GOLDEN_DASHBOARD_EXAMPLE}
\`\`\`

Example 2 — 0-Latency Nonlinear Calculator (\`a2ui_render\`):
\`\`\`
${GOLDEN_CALCULATOR_EXAMPLE}
\`\`\`

Example 3 — Config Diff Review + Blocking Confirmation (\`a2ui_ask\`):
\`\`\`
${GOLDEN_ASK_EXAMPLE}
\`\`\`

Example 4 — Validated Form + Gated Submit Button (\`a2ui_render\` / \`a2ui_ask\`):
\`\`\`
${GOLDEN_VALIDATED_FORM_EXAMPLE}
\`\`\`

`

export function apply(ctx: Context, config: Config = {}): void {
  const stateFile = resolveDefaultStateFile(config.stateFile)
  const initialEnabled = config.defaultEnabled ?? readPersistedEnabled(stateFile) ?? true
  const askTimeoutDisabled = config.askTimeoutDisabled !== false
  const sessions = new SurfaceSessions(createGenerator(), initialEnabled)
  const asks = new PendingAskRegistry()
  const fullCompactSkillContent = SKILL_PREAMBLE + sessions.promptSnippet()
  const scopedSkillContents: Record<SkillDomain, string> = {
    core: SKILL_PREAMBLE + sessions.promptSnippet('core'),
    analytics: sessions.promptSnippet('analytics'),
    devops: sessions.promptSnippet('devops'),
    forms: sessions.promptSnippet('forms'),
  }

  const isEnabledForStep = ({ agent }: { agent?: ToolExec['agent'] }) =>
    !isSubagentCall({ agent }) && sessions.isEnabled(sessionIdOf({ agent }))

  ctx.inject(['tools'], (toolsCtx) => {
    const tools = (toolsCtx as unknown as { tools: ToolsService }).tools
    toolsCtx.effect(
      () => tools.register(migrateAgyRender(sessions), { when: isEnabledForStep }),
      'dsh-genui-a2ui: a2ui_render tool',
    )
    toolsCtx.effect(
      () =>
        tools.register(enhanceAgyAsk(sessions, asks, askTimeoutDisabled), {
          when: isEnabledForStep,
        }),
      'dsh-genui-a2ui: a2ui_ask tool',
    )
  })

  ctx.inject(['systemPrompt', 'tools'], (promptCtx) => {
    const { systemPrompt, tools } = promptCtx as unknown as {
      systemPrompt?: SystemPromptService
      tools?: ToolsService
    }
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return
    promptCtx.effect(
      () =>
        systemPrompt.section({
          name: SYSTEM_PROMPT_SECTION_NAME,
          order: SYSTEM_PROMPT_SECTION_ORDER,
          interpolate: false,
          text: ({ scope, toolSet }) => {
            const agent = scope as ToolExec['agent'] | undefined
            if (!isEnabledForStep({ agent })) return ''
            if (
              tools &&
              typeof tools.get === 'function' &&
              tools.get(RENDER_TOOL, scope, toolSet) === undefined
            ) {
              return ''
            }
            return A2UI_SYSTEM_GUIDANCE
          },
        }),
      'dsh-genui-a2ui: system prompt guidance',
    )
  })

  const BUNDLED_SKILL_RANK = 600
  const SKILL_INVOCATION: SkillInvocationPolicy = {
    modelInvocable: true,
    userInvocable: true,
  }
  const skillDomainsOrder: readonly SkillDomain[] = ['core', 'analytics', 'devops', 'forms']
  const skillCandidates: readonly SkillCandidate[] = skillDomainsOrder.map((domain, idx) => ({
    name: DOMAIN_SKILL_META[domain].name,
    description: DOMAIN_SKILL_META[domain].description,
    invocation: SKILL_INVOCATION,
    source: 'bundled',
    provider: name,
    rank: BUNDLED_SKILL_RANK + idx,
    locator: DOMAIN_SKILL_META[domain].name,
  }))
  const skillDefinitionsByName = new Map<string, SkillDefinition>(
    skillDomainsOrder.map((domain) => [
      DOMAIN_SKILL_META[domain].name,
      {
        name: DOMAIN_SKILL_META[domain].name,
        description: DOMAIN_SKILL_META[domain].description,
        invocation: SKILL_INVOCATION,
        source: 'bundled',
        provider: name,
        content: scopedSkillContents[domain],
      },
    ]),
  )
  const isEnabledForSkillLookup = (options?: SkillLookupContext): boolean => {
    if (options?.scope !== undefined) {
      return isEnabledForStep({ agent: options.scope as ToolExec['agent'] })
    }
    return sessions.isEnabled('default')
  }

  let syncSkillCatalog: () => void = () => {}

  ctx.inject(['skills'], (skillCtx) => {
    const skills = (skillCtx as unknown as { skills: SkillsService }).skills
    if (typeof skills.registerProvider === 'function') {
      skillCtx.effect(() => {
        let invalidate: (() => void) | undefined
        const dispose = skills.registerProvider!((control) => {
          invalidate = control.invalidate
          return {
            name,
            list(options) {
              return Promise.resolve(isEnabledForSkillLookup(options) ? skillCandidates : [])
            },
            get(candidate, options) {
              const def = skillDefinitionsByName.get(candidate.name)
              if (def === undefined || !isEnabledForSkillLookup(options)) {
                control.invalidate()
                return Promise.resolve(undefined)
              }
              return Promise.resolve(def)
            },
          }
        })
        syncSkillCatalog = () => {
          invalidate?.()
        }
        return () => {
          syncSkillCatalog = () => {}
          invalidate = undefined
          dispose()
        }
      }, 'dsh-genui-a2ui: a2ui skill provider')
      return
    }

    skillCtx.effect(() => {
      let disposeRegistered: (() => void) | undefined
      const syncFallback = () => {
        if (sessions.isEnabled('default')) {
          if (disposeRegistered === undefined) {
            disposeRegistered = skills.register({
              name: SKILL_NAME,
              description: SKILL_DESCRIPTION,
              content: fullCompactSkillContent,
              source: 'bundled',
            })
          }
        } else if (disposeRegistered !== undefined) {
          const prev = disposeRegistered
          disposeRegistered = undefined
          prev()
        }
      }
      syncFallback()
      syncSkillCatalog = syncFallback
      return () => {
        syncSkillCatalog = () => {}
        if (disposeRegistered !== undefined) {
          const prev = disposeRegistered
          disposeRegistered = undefined
          prev()
        }
      }
    }, 'dsh-genui-a2ui: a2ui skill')
  })

  ctx.inject(['commands'], (cmdCtx) => {
    const commands = (cmdCtx as unknown as { commands: CommandsService }).commands
    cmdCtx.effect(
      () =>
        commands.register({
          name: TIER_COMMAND,
          description: HOST_MESSAGES[resolveHostLocale()].tierCommandDesc,
          input: { hint: 'on | off | status' },
          recordInput: false,
          handler({ agent, rawInput }) {
            const msg = HOST_MESSAGES[resolveHostLocale()]
            const sid = sessionIdOf({ agent })
            const arg = rawInput.trim().toLowerCase()
            if (arg === 'status') {
              return {
                kind: 'success',
                text: sessions.isEnabled(sid) ? msg.enabledStatus : msg.disabledStatus,
              }
            }
            let next: boolean
            if (arg === '' || arg === 'toggle') {
              next = !sessions.isEnabled(sid)
            } else if (arg === 'on' || arg === 'true' || arg === '1' || arg === 'full') {
              next = true
            } else if (arg === 'off' || arg === 'false' || arg === '0') {
              next = false
            } else {
              return { kind: 'error', text: msg.invalidTierArg(arg) }
            }
            sessions.setEnabled(sid, next)
            sessions.setDefaultEnabled(next)
            syncSkillCatalog()
            const logger = (ctx as unknown as { logger?: { warn?: (...a: unknown[]) => void } })
              .logger
            writePersistedEnabled(
              stateFile,
              next,
              typeof logger?.warn === 'function'
                ? (message, err) => logger.warn!(message, err)
                : undefined,
            )
            return {
              kind: 'success',
              text: next ? msg.enabledStatus : msg.disabledStatus,
            }
          },
        }),
      'dsh-genui-a2ui: /a2ui command',
    )

    cmdCtx.effect(
      () =>
        commands.register({
          name: ANSWER_COMMAND,
          description: HOST_MESSAGES[resolveHostLocale()].answerCommandDesc,
          recordInput: false,
          handler({ agent, rawInput }) {
            const msg = HOST_MESSAGES[resolveHostLocale()]
            const trimmed = rawInput.trim()
            if (trimmed === '') {
              return { kind: 'error', text: msg.missingPayload }
            }
            if (Buffer.byteLength(trimmed, 'utf8') > A2UI_LIMITS.maxDataModelBytes) {
              return { kind: 'error', text: msg.invalidPayloadJson }
            }
            let rawPayload: unknown
            try {
              rawPayload = JSON.parse(trimmed)
            } catch {
              return { kind: 'error', text: msg.invalidPayloadJson }
            }
            if (
              typeof rawPayload !== 'object' ||
              rawPayload === null ||
              Array.isArray(rawPayload)
            ) {
              return { kind: 'error', text: msg.invalidPayloadJson }
            }
            const payload = rawPayload as AskAnswerInput
            const sid = sessionIdOf({ agent })
            const settled = asks.settle(sid, payload)
            if (!settled) {
              return { kind: 'error', text: msg.noPendingAsk }
            }
            return { kind: 'success' }
          },
        }),
      'dsh-genui-a2ui: /a2ui-answer command',
    )
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        asks.disposeAll()
      },
      'dsh-genui-a2ui: pending asks cleanup',
    )
  } else {
    ctx.on(
      'dispose' as never,
      (() => {
        asks.disposeAll()
      }) as never,
    )
  }

  ctx.on(
    'session/disposed' as never,
    ((session: { id?: unknown; header?: { id?: unknown } } | null | undefined) => {
      const rawId =
        typeof session?.id === 'string' && session.id.trim() !== ''
          ? session.id.trim()
          : typeof session?.id === 'number'
            ? session.id
            : session?.header?.id
      if (typeof rawId !== 'string' && typeof rawId !== 'number') return
      const sid = String(rawId).trim()
      if (sid === '') return
      sessions.forget(sid)
      asks.forgetSession(sid)
      syncSkillCatalog()
    }) as never,
  )
}
