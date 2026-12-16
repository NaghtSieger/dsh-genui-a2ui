interface TextEdit {
  readonly start: number
  readonly end: number
  readonly replacement: string
}

interface TextSpan {
  readonly start: number
  readonly end: number
}

interface ObjEntry {
  readonly key: string
  readonly keyStart: number
  readonly keyEnd: number
  readonly valStart: number
  readonly valEnd: number
}

function isIdStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_]/.test(ch)
}

function isIdChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch)
}

function skipLitOrComment(src: string, idx: number): number {
  const ch = src[idx]
  if (ch === '#' || (ch === '-' && src[idx + 1] === '-') || (ch === '/' && src[idx + 1] === '/')) {
    const nl = src.indexOf('\n', idx + (ch === '#' ? 1 : 2))
    return nl === -1 ? src.length : nl
  }
  if (ch === '/' && src[idx + 1] === '*') {
    const end = src.indexOf('*/', idx + 2)
    return end === -1 ? src.length : end + 2
  }
  if (
    (ch === 'r' || ch === 'R') &&
    src[idx + 1] === '"' &&
    (idx === 0 || !isIdChar(src[idx - 1]))
  ) {
    if (src[idx + 2] === '"' && src[idx + 3] === '"') {
      const end = src.indexOf('"""', idx + 4)
      return end === -1 ? src.length : end + 3
    }
    const end = src.indexOf('"', idx + 2)
    return end === -1 ? src.length : end + 1
  }
  if (ch === '"' && src[idx + 1] === '"' && src[idx + 2] === '"') {
    let cur = idx + 3
    while (cur < src.length) {
      if (src[cur] === '\\') {
        cur += 2
        continue
      }
      if (src[cur] === '"' && src[cur + 1] === '"' && src[cur + 2] === '"') return cur + 3
      cur += 1
    }
    return src.length
  }
  if (ch === '"') {
    let cur = idx + 1
    while (cur < src.length) {
      if (src[cur] === '\\') {
        cur += 2
        continue
      }
      if (src[cur] === '"') return cur + 1
      cur += 1
    }
    return src.length
  }
  return -1
}

function findMatching(src: string, start: number): number {
  const open = src[start]
  const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : ''
  if (!close) return -1
  let depth = 0
  let cur = start
  while (cur < src.length) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1
      if (depth === 0) return ch === close ? cur : -1
    }
    cur += 1
  }
  return -1
}

function splitTop(src: string, start: number, end: number): TextSpan[] {
  const out: TextSpan[] = []
  let depth = 0
  let segStart = start
  let cur = start
  while (cur < end) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      out.push({ start: segStart, end: cur })
      segStart = cur + 1
    }
    cur += 1
  }
  if (segStart <= end) out.push({ start: segStart, end })
  return out
}

function findTopColon(src: string, start: number, end: number): number {
  let depth = 0
  let cur = start
  while (cur < end) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ':' && depth === 0) {
      return cur
    }
    cur += 1
  }
  return -1
}

function findTopEq(src: string, start: number, end: number): number {
  let depth = 0
  let cur = start
  while (cur < end) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
    } else if (
      ch === '=' &&
      depth === 0 &&
      src[cur + 1] !== '=' &&
      src[cur - 1] !== '!' &&
      src[cur - 1] !== '<' &&
      src[cur - 1] !== '>'
    ) {
      return cur
    }
    cur += 1
  }
  return -1
}

function skipWs(src: string, start: number, end: number): number {
  let cur = start
  while (cur < end) {
    const ch = src[cur]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      cur += 1
      continue
    }
    if (
      ch === '#' ||
      (ch === '-' && src[cur + 1] === '-') ||
      (ch === '/' && src[cur + 1] === '/') ||
      (ch === '/' && src[cur + 1] === '*')
    ) {
      const skipped = skipLitOrComment(src, cur)
      if (skipped !== -1) {
        cur = Math.min(end, skipped)
        continue
      }
    }
    break
  }
  return cur
}

function readStrLit(
  src: string,
  start: number,
  end: number,
): { litStart: number; litEnd: number } | null {
  const litStart = skipWs(src, start, end)
  if (litStart >= end) return null
  const ch = src[litStart]
  const isRaw = (ch === 'r' || ch === 'R') && src[litStart + 1] === '"'
  if (ch !== '"' && !isRaw) return null
  const litEnd = skipLitOrComment(src, litStart)
  if (litEnd === -1 || litEnd > end || skipWs(src, litEnd, end) !== end) return null
  return { litStart, litEnd }
}

function readObjEntries(src: string, openBrace: number, closeBrace: number): ObjEntry[] {
  const out: ObjEntry[] = []
  const parts = splitTop(src, openBrace + 1, closeBrace)
  for (const part of parts) {
    const colon = findTopColon(src, part.start, part.end)
    if (colon === -1) continue
    const key = src.slice(part.start, colon).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    const keyStart = src.indexOf(key, part.start)
    out.push({
      key,
      keyStart,
      keyEnd: keyStart + key.length,
      valStart: colon + 1,
      valEnd: part.end,
    })
  }
  return out
}

function fixItemsArray(
  src: string,
  openBracket: number,
  closeBracket: number,
  widget: 'Accordion' | 'Tabs',
  edits: TextEdit[],
): void {
  const items = splitTop(src, openBracket + 1, closeBracket)
  for (const item of items) {
    const openBrace = skipWs(src, item.start, item.end)
    if (openBrace >= item.end || src[openBrace] !== '{') continue
    const closeBrace = findMatching(src, openBrace)
    if (closeBrace === -1 || closeBrace > item.end) continue
    const entries = readObjEntries(src, openBrace, closeBrace)
    const keys = new Set(entries.map((entry) => entry.key))
    if (widget === 'Tabs' && !keys.has('title')) {
      const labelEntry = entries.find((entry) => entry.key === 'label')
      if (labelEntry) {
        edits.push({ start: labelEntry.keyStart, end: labelEntry.keyEnd, replacement: 'title' })
      }
    }
    const childEntry = entries.find((entry) => entry.key === 'child')
    if (childEntry) {
      const lit = readStrLit(src, childEntry.valStart, childEntry.valEnd)
      if (lit) {
        edits.push({
          start: lit.litStart,
          end: lit.litEnd,
          replacement: `Text(${src.slice(lit.litStart, lit.litEnd)})`,
        })
      }
      continue
    }
    const aliases = widget === 'Accordion' ? ['content', 'body', 'text'] : ['content', 'body']
    const aliasEntry = entries.find((entry) => aliases.includes(entry.key))
    if (aliasEntry) {
      edits.push({ start: aliasEntry.keyStart, end: aliasEntry.keyEnd, replacement: 'child' })
      const lit = readStrLit(src, aliasEntry.valStart, aliasEntry.valEnd)
      if (lit) {
        edits.push({
          start: lit.litStart,
          end: lit.litEnd,
          replacement: `Text(${src.slice(lit.litStart, lit.litEnd)})`,
        })
      }
    }
  }
}

function fixEnumArg(
  src: string,
  valStart: number,
  valEnd: number,
  mapping: Readonly<Record<string, string>>,
  edits: TextEdit[],
): void {
  const lit = readStrLit(src, valStart, valEnd)
  if (!lit) return
  const raw = src.slice(lit.litStart, lit.litEnd)
  if (raw.startsWith('"') && !raw.startsWith('"""')) {
    const value = raw.slice(1, -1)
    const mapped = mapping[value]
    if (mapped) {
      edits.push({ start: lit.litStart, end: lit.litEnd, replacement: `"${mapped}"` })
    }
  }
}

function wrapStrChildArg(src: string, valStart: number, valEnd: number, edits: TextEdit[]): void {
  const lit = readStrLit(src, valStart, valEnd)
  if (!lit) return
  edits.push({
    start: lit.litStart,
    end: lit.litEnd,
    replacement: `Text(${src.slice(lit.litStart, lit.litEnd)})`,
  })
}

const STAT_TONE_ALIASES: Readonly<Record<string, string>> = {
  default: 'neutral',
  error: 'danger',
  critical: 'danger',
  negative: 'danger',
  ok: 'success',
  positive: 'success',
  warn: 'warning',
  primary: 'info',
}

const CALLOUT_TONE_ALIASES: Readonly<Record<string, string>> = {
  default: 'info',
  tip: 'info',
  note: 'info',
  error: 'danger',
  critical: 'danger',
  warn: 'warning',
  caution: 'warning',
  ok: 'success',
}

const BADGE_TONE_ALIASES: Readonly<Record<string, string>> = {
  default: 'neutral',
  secondary: 'neutral',
  error: 'danger',
  critical: 'danger',
  ok: 'success',
  warn: 'warning',
  primary: 'info',
}

const PROGRESS_TONE_ALIASES: Readonly<Record<string, string>> = {
  default: 'brand',
  info: 'brand',
  primary: 'brand',
  neutral: 'brand',
  error: 'danger',
  critical: 'danger',
  ok: 'success',
  warn: 'warning',
}

const BUTTON_VARIANT_ALIASES: Readonly<Record<string, string>> = {
  secondary: 'default',
  outline: 'default',
  outlined: 'default',
  normal: 'default',
  neutral: 'default',
  cancel: 'default',
  subtle: 'default',
  danger: 'default',
  destructive: 'default',
  ghost: 'borderless',
  text: 'borderless',
  link: 'borderless',
  plain: 'borderless',
  flat: 'borderless',
  tertiary: 'borderless',
  solid: 'primary',
  cta: 'primary',
}

const CHOICE_DISPLAY_STYLE_ALIASES: Readonly<Record<string, string>> = {
  cards: 'checkbox',
  card: 'checkbox',
  radio: 'checkbox',
  radios: 'checkbox',
  list: 'checkbox',
  vertical: 'checkbox',
  check: 'checkbox',
  boxes: 'checkbox',
  pills: 'chips',
  pill: 'chips',
  tags: 'chips',
  tag: 'chips',
  buttons: 'chips',
  segmented: 'chips',
  inline: 'chips',
  horizontal: 'chips',
}

const CHOICE_VARIANT_ALIASES: Readonly<Record<string, string>> = {
  single: 'mutuallyExclusive',
  singleSelection: 'mutuallyExclusive',
  radio: 'mutuallyExclusive',
  exclusive: 'mutuallyExclusive',
  one: 'mutuallyExclusive',
  multiple: 'multipleSelection',
  multi: 'multipleSelection',
  multiSelection: 'multipleSelection',
  checkbox: 'multipleSelection',
  many: 'multipleSelection',
}

const RESULT_STATUS_ALIASES: Readonly<Record<string, string>> = {
  ok: 'success',
  danger: 'error',
  failed: 'error',
  fail: 'error',
  warn: 'warning',
  neutral: 'info',
}

const ENTITY_STATUS_ALIASES: Readonly<Record<string, string>> = {
  ok: 'healthy',
  active: 'healthy',
  online: 'healthy',
  running: 'ongoing',
  pending: 'ongoing',
  in_progress: 'ongoing',
  warn: 'warning',
  degraded: 'warning',
  danger: 'error',
  failed: 'error',
  critical: 'error',
  down: 'offline',
  stopped: 'offline',
}

const APPROVAL_SEVERITY_ALIASES: Readonly<Record<string, string>> = {
  info: 'low',
  normal: 'low',
  warn: 'medium',
  warning: 'medium',
  danger: 'high',
  error: 'high',
  severe: 'critical',
  urgent: 'critical',
}

function scanExpressEdits(src: string): TextEdit[] {
  const edits: TextEdit[] = []
  let cur = 0
  while (cur < src.length) {
    const skipped = skipLitOrComment(src, cur)
    if (skipped !== -1) {
      cur = skipped
      continue
    }
    const ch = src[cur]
    if (isIdStart(ch) && (cur === 0 || (!isIdChar(src[cur - 1]) && src[cur - 1] !== '.'))) {
      let end = cur + 1
      while (end < src.length && isIdChar(src[end])) end += 1
      const ident = src.slice(cur, end)
      if (
        ident === 'Accordion' ||
        ident === 'Tabs' ||
        ident === 'Stat' ||
        ident === 'Callout' ||
        ident === 'Button' ||
        ident === 'Card' ||
        ident === 'ChoicePicker' ||
        ident === 'Badge' ||
        ident === 'Progress' ||
        ident === 'Result' ||
        ident === 'EntityHeader' ||
        ident === 'ApprovalCard'
      ) {
        let lp = end
        while (lp < src.length && (src[lp] === ' ' || src[lp] === '\t')) lp += 1
        if (src[lp] === '(') {
          const rp = findMatching(src, lp)
          if (rp !== -1) {
            const args = splitTop(src, lp + 1, rp)
            if (ident === 'Accordion' || ident === 'Tabs') {
              const propName = ident === 'Accordion' ? 'items' : 'tabs'
              for (let idx = 0; idx < args.length; idx++) {
                const arg = args[idx]!
                const eq = findTopEq(src, arg.start, arg.end)
                let valStart = arg.start
                if (eq !== -1) {
                  if (src.slice(arg.start, eq).trim() !== propName) continue
                  valStart = eq + 1
                } else if (idx !== 0) {
                  continue
                }
                const lb = skipWs(src, valStart, arg.end)
                if (lb < arg.end && src[lb] === '[') {
                  const rb = findMatching(src, lb)
                  if (rb !== -1 && rb <= arg.end) {
                    fixItemsArray(src, lb, rb, ident, edits)
                  }
                }
              }
            } else {
              for (let idx = 0; idx < args.length; idx++) {
                const arg = args[idx]!
                const eq = findTopEq(src, arg.start, arg.end)
                const isNamed = eq !== -1
                const key = isNamed ? src.slice(arg.start, eq).trim() : ''
                const valStart = isNamed ? eq + 1 : arg.start
                if (ident === 'Button') {
                  if ((isNamed && key === 'child') || (!isNamed && idx === 0)) {
                    wrapStrChildArg(src, valStart, arg.end, edits)
                  } else if ((isNamed && key === 'variant') || (!isNamed && idx === 1)) {
                    fixEnumArg(src, valStart, arg.end, BUTTON_VARIANT_ALIASES, edits)
                  }
                  continue
                }
                if (ident === 'Card') {
                  if ((isNamed && key === 'child') || (!isNamed && idx === 0)) {
                    wrapStrChildArg(src, valStart, arg.end, edits)
                  }
                  continue
                }
                if (ident === 'Badge' && !isNamed && idx === 1) {
                  fixEnumArg(src, valStart, arg.end, BADGE_TONE_ALIASES, edits)
                  continue
                }
                if (!isNamed) continue
                if (ident === 'Stat' && key === 'tone') {
                  fixEnumArg(src, valStart, arg.end, STAT_TONE_ALIASES, edits)
                } else if (ident === 'Callout' && key === 'tone') {
                  fixEnumArg(src, valStart, arg.end, CALLOUT_TONE_ALIASES, edits)
                } else if (ident === 'Stat' && key === 'trend') {
                  fixEnumArg(src, valStart, arg.end, { flat: 'neutral' }, edits)
                } else if (ident === 'Badge' && key === 'tone') {
                  fixEnumArg(src, valStart, arg.end, BADGE_TONE_ALIASES, edits)
                } else if (ident === 'Progress' && key === 'tone') {
                  fixEnumArg(src, valStart, arg.end, PROGRESS_TONE_ALIASES, edits)
                } else if (ident === 'ChoicePicker' && key === 'displayStyle') {
                  fixEnumArg(src, valStart, arg.end, CHOICE_DISPLAY_STYLE_ALIASES, edits)
                } else if (ident === 'ChoicePicker' && key === 'variant') {
                  fixEnumArg(src, valStart, arg.end, CHOICE_VARIANT_ALIASES, edits)
                } else if (ident === 'Result' && key === 'status') {
                  fixEnumArg(src, valStart, arg.end, RESULT_STATUS_ALIASES, edits)
                } else if (ident === 'EntityHeader' && key === 'status') {
                  fixEnumArg(src, valStart, arg.end, ENTITY_STATUS_ALIASES, edits)
                } else if (ident === 'ApprovalCard' && key === 'severity') {
                  fixEnumArg(src, valStart, arg.end, APPROVAL_SEVERITY_ALIASES, edits)
                }
              }
            }
          }
        }
      }
      cur = end
      continue
    }
    cur += 1
  }
  return edits
}

export function normalizeAgyExpress(ui: string): string {
  if (typeof ui !== 'string') return ui
  let current = ui
  for (let pass = 0; pass < 8; pass++) {
    const edits = scanExpressEdits(current)
    if (edits.length === 0) break
    const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end)
    const kept: TextEdit[] = []
    let lastEnd = -1
    for (const edit of sorted) {
      if (edit.start >= lastEnd) {
        kept.push(edit)
        lastEnd = edit.end
      }
    }
    let next = current
    for (let i = kept.length - 1; i >= 0; i--) {
      const edit = kept[i]!
      next = next.slice(0, edit.start) + edit.replacement + next.slice(edit.end)
    }
    if (next === current) break
    current = next
  }
  return current
}
