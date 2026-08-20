export const nowIso = () => new Date().toISOString()

export const uniqueId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

export const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
