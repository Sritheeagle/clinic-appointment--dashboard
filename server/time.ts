const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getFormatter(timeZone: string) {
  let formatter = formatterCache.get(timeZone)

  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatterCache.set(timeZone, formatter)
  }

  return formatter
}

function partsAt(date: Date, timeZone: string) {
  const parts = getFormatter(timeZone).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  }
}

export function getClinicDateKey(date: Date, timeZone: string) {
  const { year, month, day } = partsAt(date, timeZone)
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

export function getClinicWeekday(dateKey: string) {
  return new Date(`${dateKey}T00:00:00.000Z`).getUTCDay()
}

export function formatDatabaseTime(time: Date) {
  return `${String(time.getUTCHours()).padStart(2, '0')}:${String(time.getUTCMinutes()).padStart(2, '0')}`
}

export function localTimeToUtc(dateKey: string, time: string, timeZone: string) {
  const [year, month, day] = dateKey.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute)
  let instant = targetAsUtc

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const local = partsAt(new Date(instant), timeZone)
    const representedAsUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)
    const adjustment = targetAsUtc - representedAsUtc

    if (adjustment === 0) {
      return new Date(instant)
    }

    instant += adjustment
  }

  throw new RangeError(`The local time ${dateKey} ${time} does not exist in ${timeZone}.`)
}

export function formatClinicTime(date: Date, timeZone: string) {
  const { hour, minute } = partsAt(date, timeZone)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}
