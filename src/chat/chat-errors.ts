import { HttpStatus } from '@nestjs/common'

/** What to tell the person when the chat failed, by what went wrong. */
export function chatErrorForUser(err: unknown): { message: string; status: HttpStatus } {
  const text = (err instanceof Error ? err.message : String(err)).toLowerCase()
  const status = (err as { status?: unknown } | null)?.status
  if (status === 429 || status === 503 || /high demand|overloaded|unavailable|rate limit|quota|resource.?exhausted|try again later/.test(text)) {
    return {
      message: 'The AI is busy right now. Try again in a minute.',
      status: HttpStatus.SERVICE_UNAVAILABLE,
    }
  }
  if (/timed? ?out|timeout|deadline/.test(text)) {
    return {
      message: 'That took too long to answer. Try again, or ask about fewer days.',
      status: HttpStatus.GATEWAY_TIMEOUT,
    }
  }
  return {
    message: 'Something went wrong on our side. Try again in a moment.',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
  }
}
