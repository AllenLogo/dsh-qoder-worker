/**
 * Durable check-in state for this profile.
 *
 * The state is display-and-idempotence data, not a credential, so it lives in a
 * plain JSON file beside the plugin's other per-profile data rather than in the
 * credential store. A read failure degrades to an empty state instead of throwing:
 * losing the log is not a reason to stop claiming, and the worst outcome of a lost
 * `settled` marker is one redundant "already claimed" answer from upstream.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { QoderCheckInState, QoderCheckInStore } from '../dsh/checkin-scheduler.ts'

/** Environment override for the whole data directory. */
export const qoderDataDirEnv = 'DSH_QODER_WORKER_DATA_DIR'

/**
 * Directory holding this plugin's own state.
 *
 * `$DSH_HOME` is honoured so a non-default harness home keeps its data with it.
 */
export function qoderDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[qoderDataDirEnv]?.trim()
  if (override) return override
  const home = env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'qoder-worker')
}

/** Report the file this store uses, for the card to display. */
export function checkInStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(qoderDataDir(env), 'checkin-status.json')
}

function emptyState(): QoderCheckInState {
  return { version: 1, settled: {}, logs: [] }
}

/** Accept only the documented shape; anything else reads as empty. */
function decode(raw: unknown): QoderCheckInState {
  if (raw === null || typeof raw !== 'object') return emptyState()
  const value = raw as Partial<QoderCheckInState>
  if (value.version !== 1) return emptyState()
  const settled: QoderCheckInState['settled'] = {}
  if (value.settled !== null && typeof value.settled === 'object') {
    for (const [key, entry] of Object.entries(value.settled)) {
      if (entry === null || typeof entry !== 'object') continue
      const atMs = (entry as { atMs?: unknown }).atMs
      const amount = (entry as { amount?: unknown }).amount
      if (typeof atMs !== 'number' || !Number.isFinite(atMs)) continue
      settled[key] = { atMs, ...typeof amount === 'number' && Number.isFinite(amount) ? { amount } : {} }
    }
  }
  const logs = Array.isArray(value.logs)
    ? value.logs.filter((entry): entry is QoderCheckInState['logs'][number] => entry !== null
      && typeof entry === 'object'
      && typeof (entry as { id?: unknown }).id === 'string'
      && typeof (entry as { accountId?: unknown }).accountId === 'string'
      && typeof (entry as { date?: unknown }).date === 'string'
      && typeof (entry as { atMs?: unknown }).atMs === 'number')
    : []
  return { version: 1, settled, logs }
}

/** JSON-file store under this profile's data directory. */
export class FileCheckInStore implements QoderCheckInStore {
  private readonly path: string

  constructor(path = checkInStatePath()) {
    this.path = path
  }

  read(): QoderCheckInState {
    try {
      if (!existsSync(this.path)) return emptyState()
      return decode(JSON.parse(readFileSync(this.path, 'utf8')))
    } catch {
      // A corrupt or unreadable file must not stop the sweep.
      return emptyState()
    }
  }

  write(state: QoderCheckInState): void {
    // Write a sibling temporary file and rename, so a crash mid-write cannot leave a
    // truncated document that decodes as empty and repeats a settled day.
    const temporary = `${this.path}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      renameSync(temporary, this.path)
    } catch {
      // Persistence is best-effort; the in-process state stays authoritative.
    } finally {
      rmSync(temporary, { force: true })
    }
  }
}
