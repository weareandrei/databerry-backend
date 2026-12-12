import { z } from 'zod'

/** `POST /billing/checkout-session` (the Stripe webhook is raw-body and not validated here). */
export const CheckoutSessionBody = z.object({
  planId: z.string().trim().min(1).max(100),
})
export type CheckoutSessionBody = z.infer<typeof CheckoutSessionBody>
