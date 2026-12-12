import { z } from 'zod'

/** `PATCH /google-analytics/property?connectionId=` */
export const SaveGaPropertyBody = z.object({
  propertyId: z.string().trim().min(1).max(200),
})
export type SaveGaPropertyBody = z.infer<typeof SaveGaPropertyBody>
