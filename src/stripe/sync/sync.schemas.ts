import { z } from 'zod'

/** `POST /stripe/connections/:connectionId/reload` — `days` defaults to 30 when omitted/null. */
export const ReloadBody = z.object({
  days: z.number().int().min(1).max(90).nullable().optional(),
})
export type ReloadBody = z.infer<typeof ReloadBody>
