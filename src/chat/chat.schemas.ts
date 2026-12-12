import { z } from 'zod'

export const MAX_CHAT_MESSAGES = 50
export const MAX_CHAT_MESSAGE_CHARS = 8_000

const ChatMessage = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().max(MAX_CHAT_MESSAGE_CHARS),
})

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/**
 * The frontend sends the WHOLE stored conversation every turn, and keeps
 * it (in localStorage) even when a turn fails. So instead of rejecting a
 * long or once-oversized history forever, keep the most recent
 * `MAX_CHAT_MESSAGES` (starting on a user turn) and clip older messages;
 * only the newest message — the prompt being sent — is held to the limit.
 */
function trimHistory(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw
  let recent: unknown[] = raw
  if (raw.length > MAX_CHAT_MESSAGES) {
    recent = raw.slice(-MAX_CHAT_MESSAGES)
    const firstUser = recent.findIndex(m => isRecord(m) && m.role === 'user')
    if (firstUser > 0) recent = recent.slice(firstUser)
  }
  return recent.map((m, i) =>
    i < recent.length - 1 &&
    isRecord(m) &&
    typeof m.content === 'string' &&
    m.content.length > MAX_CHAT_MESSAGE_CHARS
      ? { ...m, content: m.content.slice(0, MAX_CHAT_MESSAGE_CHARS) }
      : m,
  )
}

const isTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** `POST /chat`. The frontend also sends `projectId`, which the agent doesn't use yet (stripped). */
export const ChatBody = z.object({
  messages: z.preprocess(trimHistory, z.array(ChatMessage).max(MAX_CHAT_MESSAGES)),
  tz: z
    .string()
    .max(100)
    .refine(isTimezone, 'must be an IANA timezone (e.g. Europe/London)')
    .nullable()
    .optional(),
})
export type ChatBody = z.infer<typeof ChatBody>
