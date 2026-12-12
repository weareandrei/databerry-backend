import { z } from 'zod'

/** `PUT /project-settings/:projectId`. `null` clears a value; omitted keys are left alone. */
export const UpdateProjectSettingsBody = z.object({
  conversionConnectionId: z.uuid().nullable().optional(),
  conversionEvent: z.string().max(500).nullable().optional(),
})
export type UpdateProjectSettingsBody = z.infer<typeof UpdateProjectSettingsBody>
