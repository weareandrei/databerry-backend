import { z } from 'zod'

/** `PUT /user-settings`. `null` clears a value; omitted keys are left alone. */
export const UpdateUserSettingsBody = z.object({
  preferredTrafficConnectionId: z.uuid().nullable().optional(),
  /** Sanitised to an IANA name (or `'UTC'`) by the service. */
  timezone: z.string().max(100).nullable().optional(),
})
export type UpdateUserSettingsBody = z.infer<typeof UpdateUserSettingsBody>
