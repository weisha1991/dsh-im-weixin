/**
 * Small durable state for the Weixin adapter: the long-poll cursor and a cross-process
 * polling lock, stored under $DSH_HOME/im-weixin by default.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const POLLING_LOCK_HEARTBEAT_MS = 5_000
export const POLLING_LOCK_STALE_MS = 60_000

export function defaultStateDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'im-weixin')
}

function keyOf(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 32)
}

function statePath(stateDir, key) {
  return join(stateDir, `${keyOf(key)}.json`)
}

function lockPath(stateDir, key) {
  return join(stateDir, 'locks', `${keyOf(key)}.lock`)
}

async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

export async function readWeixinCursor({ stateDir, key }) {
  try {
    const text = await readFile(statePath(stateDir, key), 'utf8')
    const parsed = JSON.parse(text)
    return typeof parsed?.buf === 'string' ? parsed.buf : undefined
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return undefined
    throw error
  }
}

export async function writeWeixinCursor({ stateDir, key, buf }) {
  if (typeof buf !== 'string') return
  await ensureDir(stateDir)
  const file = statePath(stateDir, key)
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tmp, JSON.stringify({ buf, updatedAt: Date.now() }), { mode: 0o600 })
  await rename(tmp, file)
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Acquire the per-bot polling lock. Returns null while another live owner holds it;
 * stale locks are taken over.
 */
export async function acquireWeixinPollingLock({
  stateDir,
  key,
  now = () => Date.now(),
  heartbeatMs = POLLING_LOCK_HEARTBEAT_MS,
  staleMs = POLLING_LOCK_STALE_MS,
}) {
  await ensureDir(join(stateDir, 'locks'))
  const file = lockPath(stateDir, key)
  const owner = { pid: process.pid, nonce: randomUUID(), updatedAt: now() }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(file, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(owner))
      } finally {
        await handle.close()
      }
      const timer = setInterval(() => {
        const stamp = new Date(now())
        utimes(file, stamp, stamp).catch(() => {})
      }, heartbeatMs)
      timer.unref?.()
      return {
        async release() {
          clearInterval(timer)
          try {
            const current = JSON.parse(await readFile(file, 'utf8'))
            if (current?.pid === owner.pid && current?.nonce === owner.nonce) await rm(file, { force: true })
          } catch {
            // A missing or replaced lock is not ours to remove.
          }
        },
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const info = await stat(file)
        const existing = JSON.parse(await readFile(file, 'utf8'))
        const age = now() - Math.max(info.mtimeMs, Number(existing?.updatedAt) || 0)
        if (age < staleMs && pidAlive(Number(existing?.pid))) return null
        await rm(file, { force: true })
      } catch {
        // Race with the owner or a bad lock file: retry once, then report busy.
      }
    }
  }
  return null
}
