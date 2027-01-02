import { z } from 'zod'
import { jsonRecord } from '../common/validation/json-record'

const name = z.string().trim().min(1).max(200)
/** `null` / omitted = "Common" (shared across all projects). */
const projectId = z.uuid().nullable()

/**
 * Types created by `POST /connections`. GA / Calendly / Sentry come from
 * their OAuth callbacks; accepting them here made a connection with no
 * credentials (and no plan check).
 */
export const API_CREATED_CONNECTION_TYPES = [
  'posthog',
  'stripe_manual',
  'polar',
  'webhook',
  'vercel',
  'mcp',
] as const

/** `POST /connections` — `config` holds type-specific credentials (apiKey, serverUrl, …). */
export const CreateConnectionBody = z.object({
  name,
  type: z.enum(API_CREATED_CONNECTION_TYPES),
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

/** `PATCH /connections/:id/webhook-settings` */
export const UpdateWebhookSettingsBody = z.object({
  pushNotifications: z.boolean(),
})
export type UpdateWebhookSettingsBody = z.infer<typeof UpdateWebhookSettingsBody>
