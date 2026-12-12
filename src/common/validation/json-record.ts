import { z } from 'zod'

/**
 * A free-form JSON object (view config, connection credentials…) whose
 * shape belongs to the service, but whose size is capped so one request
 * can't park megabytes in a jsonb column.
 */
export const jsonRecord = (maxChars: number) =>
  z.record(z.string().max(200), z.unknown()).refine(v => JSON.stringify(v).length <= maxChars, {
    message: `must be at most ${maxChars} characters as JSON`,
  })
