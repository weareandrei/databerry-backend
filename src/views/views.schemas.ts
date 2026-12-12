import { z } from 'zod'
import { jsonRecord } from '../common/validation/json-record'

const name = z.string().trim().min(1).max(200)
const config = jsonRecord(64_000)

/**
 * `POST /views`. The frontend sends a whole `Widget` minus server fields,
 * so `folderId: null` (project root) and `value: null` arrive too —
 * `value` and anything else unknown are stripped.
 */
export const CreateViewBody = z.object({
  projectId: z.uuid(),
  folderId: z.uuid().nullable().optional(),
  connectionId: z.uuid().nullable().optional(),
  connectionType: z.string().min(1).max(64),
  type: z.string().min(1).max(100),
  name,
  config: config.optional(),
})
export type CreateViewBody = z.infer<typeof CreateViewBody>

/** `PATCH /views/reorder` — `folderId: null` targets the project root. */
export const ReorderViewsBody = z.object({
  projectId: z.uuid(),
  folderId: z.uuid().nullable().default(null),
  orderedViewIds: z.array(z.uuid()).max(500),
})
export type ReorderViewsBody = z.infer<typeof ReorderViewsBody>

/** `PATCH /views/:id` — `config` replaces the stored one; `connectionId: null` detaches. */
export const UpdateViewBody = z.object({
  config: config.optional(),
  name: name.optional(),
  connectionId: z.uuid().nullable().optional(),
})
export type UpdateViewBody = z.infer<typeof UpdateViewBody>
