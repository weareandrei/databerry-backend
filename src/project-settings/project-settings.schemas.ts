import { z } from 'zod'

/** `PUT /project-settings/:projectId`. `null` clears a value; omitted keys are left alone. */
export const UpdateProjectSettingsBody = z.object({
  conversionConnectionId: z.uuid().nullable().optional(),
  conversionEvent: z.string().max(500).nullable().optional(),
  /** Which tiles the project's top row shows, in order. `null` = the default ones. */
  keyTiles: z.array(z.string().min(1).max(60)).max(20).nullable().optional(),
})
export type UpdateProjectSettingsBody = z.infer<typeof UpdateProjectSettingsBody>
