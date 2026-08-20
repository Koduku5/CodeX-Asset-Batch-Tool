export type JsonRecord = Record<string, any>

export type ToastTone = "good" | "warning" | "error"

export type ToastState = {
  id: number
  tone: ToastTone
  message: string
}

export type Notify = (message: string, tone?: ToastTone) => void
