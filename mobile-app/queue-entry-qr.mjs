export const QUEUE_ENTRY_CODE_LENGTH = 6

export function parseQueueEntryQr(payload) {
  if (typeof payload !== 'string') return null
  const code = payload.toUpperCase()
  if (!/^[A-Z0-9]{6}$/.test(code)) return null

  return { flow: 'queue-entry', version: 1, code }
}
