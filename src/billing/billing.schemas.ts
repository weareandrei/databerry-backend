import { z } from 'zod'

/** `POST /billing/checkout-session` (the Polar webhook is raw-body and verified by signature instead). */
export const CheckoutSessionBody = z.object({
  planId: z.string().trim().min(1).max(100),
})
export type CheckoutSessionBody = z.infer<typeof CheckoutSessionBody>
