import { z } from 'zod'

const name = z.string().trim().min(1).max(200)

/** `POST /folders` — `parentId: null` (or omitted) = top level of the project. */
export const CreateFolderBody = z.object({
  name,
  parentId: z.uuid().nullable().default(null),
  projectId: z.uuid(),
})
export type CreateFolderBody = z.infer<typeof CreateFolderBody>

/** `PATCH /folders/:id` */
export const UpdateFolderBody = z.object({
  name: name.optional(),
  color: z.string().max(32).optional(),
})
export type UpdateFolderBody = z.infer<typeof UpdateFolderBody>
