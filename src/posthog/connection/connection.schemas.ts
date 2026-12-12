import { z } from 'zod'

/**
 * `POST /posthog/connection/projects`. Empty strings still reach the
 * controller, which answers them with its own specific errors.
 */
export const ListPosthogProjectsBody = z.object({
  apiKey: z.string().max(500),
  /** e.g. `https://us.posthog.com`; checked by `assertSafePosthogHost`. */
  host: z.string().max(2_048),
})
export type ListPosthogProjectsBody = z.infer<typeof ListPosthogProjectsBody>
