import { z } from 'zod'

/** `POST /feedback` — the controller rounds `rating`; `message: null` = rating only. */
export const FeedbackBody = z.object({
  rating: z.number().min(1).max(5),
  message: z.string().trim().max(5_000).nullable().optional(),
})
export type FeedbackBody = z.infer<typeof FeedbackBody>
