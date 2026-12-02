import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { SESSION_DIR, SESSION_FILE } from './config.ts'

export async function sessionExists(): Promise<boolean> {
  try {
    await fs.access(SESSION_FILE)
    return true
  } catch {
    return false
  }
}

export async function ensureSessionDir(): Promise<void> {
  await fs.mkdir(SESSION_DIR, { recursive: true, mode: 0o700 })
  await fs.chmod(SESSION_DIR, 0o700).catch(() => {})
}

// Atomically publish only complete storage state, with private permissions
// from creation. Keep the existing local-only credential storage boundary.
export async function saveSessionState(state: unknown): Promise<void> {
  await ensureSessionDir()
  const temporaryFile = path.join(SESSION_DIR, `.session-${randomUUID()}.tmp`)
  try {
    await fs.writeFile(temporaryFile, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
    await fs.rename(temporaryFile, SESSION_FILE)
  } finally {
    await fs.unlink(temporaryFile).catch(() => {})
  }
}

export async function removeSession(): Promise<void> {
  try {
    await fs.unlink(SESSION_FILE)
  } catch {
    /* no session file */
  }
}

export async function readSessionMeta(): Promise<{
  savedAt: string | null
}> {
  if (!(await sessionExists())) {
    return { savedAt: null }
  }
  try {
    const stat = await fs.stat(SESSION_FILE)
    return { savedAt: stat.mtime.toISOString() }
  } catch {
    return { savedAt: null }
  }
}

export function sessionFilePath(): string {
  return SESSION_FILE
}

/** Best-effort wipe of session dir contents except keeping the folder. */
export async function clearSessionDir(): Promise<void> {
  await ensureSessionDir()
  const entries = await fs.readdir(SESSION_DIR)
  await Promise.all(
    entries.map((name) => fs.unlink(path.join(SESSION_DIR, name)).catch(() => {})),
  )
}
