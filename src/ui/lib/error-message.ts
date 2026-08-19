export const safeMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback
