import { z } from 'zod'

const name = z.string().trim().min(1).max(200)
/** Normalised (scheme added, junk → null) by the service. */
const websiteUrl = z.string().max(2_048).nullable().optional()

/** `POST /projects` */
export const CreateProjectBody = z.object({ name, websiteUrl })
export type CreateProjectBody = z.infer<typeof CreateProjectBody>

/** `PATCH /projects/:id` — only the keys sent are changed; `websiteUrl: null` clears it. */
export const UpdateProjectBody = z.object({
  name: name.optional(),
  color: z.string().max(32).optional(),
  websiteUrl,
})
export type UpdateProjectBody = z.infer<typeof UpdateProjectBody>
