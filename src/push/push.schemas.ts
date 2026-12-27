import { z } from 'zod'

/** An Expo push token, as the mobile app gets it from `getExpoPushTokenAsync`. */
export const ExpoPushToken = z
  .string()
  .trim()
  .max(200)
  .regex(/^Expo(nent)?PushToken\[[^\]]+\]$/, 'must be an Expo push token')

/** `POST /push-tokens` — the mobile app registers this phone. */
export const RegisterPushTokenBody = z.object({
  token: ExpoPushToken,
  platform: z.enum(['ios', 'android']).optional(),
})
export type RegisterPushTokenBody = z.infer<typeof RegisterPushTokenBody>

/** `DELETE /push-tokens` — on sign-out, so a shared phone stops getting them. */
export const RemovePushTokenBody = z.object({
  token: ExpoPushToken,
})
export type RemovePushTokenBody = z.infer<typeof RemovePushTokenBody>
