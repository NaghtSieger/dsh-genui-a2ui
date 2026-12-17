import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const A2UI_TOGGLE_RPC_ENDPOINT = 'a2ui-session-toggle'
export const A2UI_TOGGLE_RPC_PATH = `/api/${A2UI_TOGGLE_RPC_ENDPOINT}`

const MAX_STORED_SESSIONS = 2000
const MAX_DEFAULT_HISTORY = 200

export interface DefaultTransition {
  readonly enabled: boolean
  readonly at: number
}

export interface SessionToggleEntry {
  readonly enabled: boolean
  readonly updatedAt: number
}

export interface PersistedSwitchState {
  readonly version: 2
  initialDefault: boolean
  defaultEnabled: boolean
  defaultUpdatedAt: number
  defaultHistory: DefaultTransition[]
  sessions: Record<string, SessionToggleEntry>
}

export interface SessionToggleSnapshot {
  readonly sessionId: string
  readonly enabled: boolean
  readonly explicit: boolean
  readonly defaultEnabled: boolean
}

function normalizeDefaultHistory(rawHistory: unknown): DefaultTransition[] {
  if (!Array.isArray(rawHistory)) return []
  const normalized: DefaultTransition[] = []
  for (const item of rawHistory) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as { enabled?: unknown; at?: unknown }
    if (typeof rec.enabled !== 'boolean') continue
    if (typeof rec.at !== 'number' || !Number.isFinite(rec.at)) continue
    normalized.push({ enabled: rec.enabled, at: rec.at })
  }
  normalized.sort((a, b) => a.at - b.at)
  return normalized
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function resolveReadableStatePath(stateFile: string): string | null {
  let target = stateFile
  if (!existsSync(target) && target.endsWith('dsh-genui-a2ui-state.json')) {
    const legacy = join(dirname(target), 'dsh-a2ui-state.json')
    if (existsSync(legacy)) target = legacy
  }
  return existsSync(target) ? target : null
}

export function createEmptySwitchState(seedDefault: boolean): PersistedSwitchState {
  return {
    version: 2,
    initialDefault: seedDefault,
    defaultEnabled: seedDefault,
    defaultUpdatedAt: 0,
    defaultHistory: [],
    sessions: {},
  }
}

export function readPersistedSwitchState(
  stateFile: string | null,
  seedDefault: boolean,
): PersistedSwitchState {
  if (!stateFile) return createEmptySwitchState(seedDefault)
  try {
    const target = resolveReadableStatePath(stateFile)
    if (!target) return createEmptySwitchState(seedDefault)
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return createEmptySwitchState(seedDefault)
    }
    const sessions: Record<string, SessionToggleEntry> = {}
    if (
      typeof parsed.sessions === 'object' &&
      parsed.sessions !== null &&
      !Array.isArray(parsed.sessions)
    ) {
      for (const [id, rawEntry] of Object.entries(parsed.sessions as Record<string, unknown>)) {
        if (id.length === 0 || typeof rawEntry !== 'object' || rawEntry === null) continue
        const entry = rawEntry as { enabled?: unknown; updatedAt?: unknown }
        if (typeof entry.enabled === 'boolean') {
          sessions[id] = {
            enabled: entry.enabled,
            updatedAt: parseTimestamp(entry.updatedAt),
          }
        }
      }
    }
    const initialDefault =
      typeof parsed.initialDefault === 'boolean' ? parsed.initialDefault : seedDefault
    const defaultEnabled =
      typeof parsed.defaultEnabled === 'boolean' ? parsed.defaultEnabled : initialDefault
    const defaultUpdatedAt =
      parseTimestamp(parsed.defaultUpdatedAt) || parseTimestamp(parsed.updatedAt)
    const defaultHistory = normalizeDefaultHistory(parsed.defaultHistory)
    if (defaultHistory.length === 0 && defaultEnabled !== initialDefault && defaultUpdatedAt > 0) {
      defaultHistory.push({ enabled: defaultEnabled, at: defaultUpdatedAt })
    }
    return {
      version: 2,
      initialDefault,
      defaultEnabled,
      defaultUpdatedAt,
      defaultHistory,
      sessions,
    }
  } catch {
    return createEmptySwitchState(seedDefault)
  }
}

export function resolveDefaultAt(
  state: PersistedSwitchState,
  createdAt: number | undefined,
): boolean {
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) {
    if (state.defaultHistory.length === 0) return state.defaultEnabled
    let value = state.initialDefault
    for (const entry of state.defaultHistory) {
      if (entry.at <= createdAt) value = entry.enabled
      else break
    }
    return value
  }
  return state.defaultEnabled
}

export function recordDefaultTransition(
  state: PersistedSwitchState,
  nextEnabled: boolean,
  now: number,
): void {
  state.defaultEnabled = nextEnabled
  state.defaultUpdatedAt = now
  const history = state.defaultHistory
  const last = history.length > 0 ? history[history.length - 1] : undefined
  if (last && last.at === now) {
    history[history.length - 1] = { enabled: nextEnabled, at: now }
  } else if (last) {
    if (last.enabled !== nextEnabled) {
      history.push({ enabled: nextEnabled, at: now })
    }
  } else if (nextEnabled !== state.initialDefault) {
    history.push({ enabled: nextEnabled, at: now })
  }
  while (history.length > MAX_DEFAULT_HISTORY) {
    const evicted = history.shift()
    if (evicted) state.initialDefault = evicted.enabled
  }
}

function pruneSessions(
  sessions: Record<string, SessionToggleEntry>,
): Record<string, SessionToggleEntry> {
  const entries = Object.entries(sessions)
  if (entries.length <= MAX_STORED_SESSIONS) return sessions
  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
  return Object.fromEntries(entries.slice(0, MAX_STORED_SESSIONS))
}

const warnedSwitchStateFiles = new Set<string>()

export function writePersistedSwitchState(
  stateFile: string | null,
  state: PersistedSwitchState,
  onWarn?: (message: string, err: unknown) => void,
): boolean {
  if (!stateFile) return false
  const prunedSessions = pruneSessions(state.sessions)
  state.sessions = prunedSessions
  const payload = {
    version: 2,
    initialDefault: state.initialDefault,
    defaultEnabled: state.defaultEnabled,
    defaultUpdatedAt: state.defaultUpdatedAt,
    updatedAt: new Date(state.defaultUpdatedAt || Date.now()).toISOString(),
    defaultHistory: state.defaultHistory,
    sessions: prunedSessions,
  }
  const tmpPath = `${stateFile}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    mkdirSync(dirname(stateFile), { recursive: true })
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, stateFile)
    return true
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {}
    const code = (err as { code?: unknown } | null)?.code
    if (code !== 'ENOENT' && !warnedSwitchStateFiles.has(stateFile)) {
      warnedSwitchStateFiles.add(stateFile)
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
