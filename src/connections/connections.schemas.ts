import { z } from 'zod'
import { jsonRecord } from '../common/validation/json-record'

const name = z.string().trim().min(1).max(200)
/** `null` / omitted = "Common" (shared across all projects). */
const projectId = z.uuid().nullable()

/** `POST /connections` — `config` holds type-specific credentials (apiKey, serverUrl, …). */
export const CreateConnectionBody = z.object({
  name,
  type: z.string().min(1).max(64),
  projectId: projectId.optional(),
  config: jsonRecord(64_000).optional(),
})
export type CreateConnectionBody = z.infer<typeof CreateConnectionBody>

/** `PATCH /connections/:id` */
export const UpdateConnectionBody = z.object({
  name: name.optional(),
})
export type UpdateConnectionBody = z.infer<typeof UpdateConnectionBody>

/** `PATCH /connections/:id/project` — `projectId: null` moves it to Common. */
export const UpdateConnectionProjectBody = z.object({
  projectId,
})
export type UpdateConnectionProjectBody = z.infer<typeof UpdateConnectionProjectBody>

/** `POST /connections/:id/webhook-keys` */
export const CreateWebhookKeyBody = z.object({
  name,
})
export type CreateWebhookKeyBody = z.infer<typeof CreateWebhookKeyBody>
