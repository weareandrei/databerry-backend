import { z } from 'zod'

/** `POST /stripe/connections/:connectionId/products` — `[]` = "All products". Ids are Stripe `prod_…`, not UUIDs. */
export const SetProductsBody = z.object({
  productIds: z.array(z.string().min(1).max(255)).max(500),
})
export type SetProductsBody = z.infer<typeof SetProductsBody>
