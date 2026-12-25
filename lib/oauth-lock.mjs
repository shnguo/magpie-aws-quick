// Magpie's desktop host and CLI can be separate processes sharing one store.
// mkdir is exclusive on the local filesystem. A unique, empty subdirectory
// lets a late owner release only its own lock after crash recovery.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmdirSync, statSync, utimesSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const abandonedMs = 120_000

function tryLock(dir, keepAlive = false) {
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    try {
      const [owner] = readdirSync(dir)
      if (owner && !/^[a-f0-9-]{36}$/.test(owner)) return null
      const stamp = owner ? path.join(dir, owner) : dir
      if (Date.now() - statSync(stamp).mtimeMs > abandonedMs) {
        if (owner) rmdirSync(stamp)
        rmdirSync(dir)
      }
    } catch (e) {
      // Another process can release or replace the lock while we check it.
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e
    }
    return null
  }
  const owner = path.join(dir, randomUUID())
  try {
    mkdirSync(owner, { mode: 0o700 })
  } catch (error) {
    try { rmdirSync(dir) } catch {}
    throw error
  }
  const timer = keepAlive && setInterval(() => {
    const now = new Date()
    try { utimesSync(owner, now, now) } catch { /* lock no longer present */ }
  }, abandonedMs / 4)
  if (timer) timer.unref?.()
  return () => {
    if (timer) clearInterval(timer)
    try { rmdirSync(owner); rmdirSync(dir) } catch { /* already reclaimed */ }
  }
}

function busy() {
  return Object.assign(new Error('Quick sign-in is being updated. Please retry.'), { status: 503 })
}

// Only synchronous read/modify/rename operations run under the file lock.
// A writer never holds this lock while waiting for a network request.
export function withStoreWrite(file, update) {
  const lock = file + '.write.lock'
  let sleeper
  for (let i = 0; i < 100; i++) {
    const release = tryLock(lock)
    if (release) {
      try { return update() } finally { release() }
    }
    sleeper ??= new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(sleeper, 0, 0, 5)
  }
  throw busy()
}

// Long waits are asynchronous and scoped to one grant. A different account
// or a fresh sign-in can proceed immediately.
export async function withRenewalLock(lock, renew) {
  for (let i = 0; i < 600; i++) {
    const release = tryLock(lock, true)
    if (release) {
      try { return await renew() } finally { release() }
    }
    await delay(50)
  }
  throw busy()
}
