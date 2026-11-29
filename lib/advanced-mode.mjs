// Account settings can change after an upgrade. Share a lookup across concurrent
// requests, including independent plugin loaders for the same account identity.
import { QuickWsError } from './quickws.mjs'

const accounts = new Map()
const TTL = 5 * 60_000

export async function advancedModeEnabled(account, socket, signal, recheck = false) {
  const aborted = () => new QuickWsError('aborted', { kind: 'abort' })
  if (signal?.aborted) throw aborted()
  const now = Date.now()
  for (const [key, reading] of accounts) {
    if (reading.until <= now) accounts.delete(key)
  }
  let entry = accounts.get(account)
  if (!entry || (recheck && entry.until !== Infinity && entry.enabled !== false)) {
    const reading = { until: Infinity }
    reading.promise = socket.readAdvancedMode().then(enabled => {
      reading.enabled = enabled
      reading.until = Date.now() + (enabled === undefined ? 15_000 : TTL)
      return enabled
    }, error => {
      accounts.delete(account)
      throw error
    })
    accounts.set(account, reading)
    entry = reading
  }
  if (!signal) return entry.promise
  // One cancelled chat must not cancel the shared read for other callers.
  const cancelled = Promise.withResolvers()
  const cancel = () => cancelled.reject(aborted())
  signal.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([entry.promise, cancelled.promise]) }
  finally { signal.removeEventListener('abort', cancel) }
}
