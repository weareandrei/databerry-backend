import { z } from 'zod'

/**
 * `POST /contact`. Types and hard size caps only: the controller runs the
 * honeypot first (a bot must get a silent 200, not a 400 that tells it
 * what to fix) and then its own friendlier email/length messages.
 */
export const ContactBody = z.object({
  email: z.string().max(320).default(''),
  message: z.string().max(20_000).default(''),
  /** Honeypot — real users send `''`; any non-empty value is silently absorbed. */
  website: z.string().max(2_000).optional(),
})
export type ContactBody = z.infer<typeof ContactBody>
