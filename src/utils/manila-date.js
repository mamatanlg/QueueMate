function parseBusinessDate(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const date = dateOnly
    ? new Date(`${value}T00:00:00+08:00`)
    : new Date(value)
  if (Number.isNaN(date.getTime())) return null

  if (dateOnly) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: 'Asia/Manila',
    }).formatToParts(date)
    const values = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]))
    if (`${values.year}-${values.month}-${values.day}` !== value) return null
  }

  return date
}

export function formatManilaBusinessDate(value) {
  const date = parseBusinessDate(value)
  if (!date) return 'Business date unavailable'

  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'Asia/Manila',
  })
}

export function formatManilaTime(value) {
  if (value === null || value === undefined || value === '') return '—'
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '—'

  return date.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Manila',
  })
}

export function formatManilaTimestamp(value) {
  if (value === null || value === undefined || value === '') return '—'
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('en-PH', { timeZone: 'Asia/Manila' })
}
