import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common'
import { isMissingTableError, warnOnce } from '../common/schema-compat'
import { PushRepository } from './push.repository'

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'
/** Expo accepts at most 100 messages per request. */
const EXPO_BATCH = 100

export interface PushMessage {
  title: string
  body: string
  /** Handed to the app when the notification is tapped. */
  data?: Record<string, unknown>
}

interface ExpoTicket {
  status: 'ok' | 'error'
  message?: string
  details?: { error?: string }
}

/**
 * Phone notifications through Expo's push service. The Databerry mobile
 * app registers each phone's Expo push token (`POST /push-tokens`); a
 * send goes to every phone of that user.
 *
 * `EXPO_ACCESS_TOKEN` is only needed when "enhanced push security" is on
 * for the Expo project.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name)

  constructor(private readonly pushRepository: PushRepository) {}

  async registerToken(userId: string, token: string, platform: string | null): Promise<void> {
    const { error } = await this.pushRepository.upsertToken({ token, user_id: userId, platform })
    if (error) {
      this.logger.warn(`registerToken failed (user=${userId}): ${error.message}`)
      throw new InternalServerErrorException("Couldn't turn on notifications. Please try again.")
    }
  }

  async removeToken(userId: string, token: string): Promise<void> {
    const { error } = await this.pushRepository.removeToken(token, userId)
    if (error) this.logger.warn(`removeToken failed (user=${userId}): ${error.message}`)
  }

  /** Sends to every phone of the user. Never throws: a failed push must not fail the caller. */
  async sendToUser(userId: string, message: PushMessage): Promise<number> {
    try {
      const { data, error } = await this.pushRepository.findTokensByUser(userId)
      if (error) {
        if (isMissingTableError(error)) {
          warnOnce(
            this.logger,
            'push_tokens',
            'push_tokens table is missing — phone notifications are off. Apply scripts/2026-12-webhook-events.sql.',
          )
        } else {
          this.logger.warn(`sendToUser: token lookup failed (user=${userId}): ${error.message}`)
        }
        return 0
      }
      const tokens = (data ?? []).map(row => row.token as string)
      if (tokens.length === 0) return 0

      let sent = 0
      const gone: string[] = []
      for (let i = 0; i < tokens.length; i += EXPO_BATCH) {
        const batch = tokens.slice(i, i + EXPO_BATCH)
        const tickets = await this.sendBatch(batch, message)
        tickets.forEach((ticket, index) => {
          if (ticket.status === 'ok') sent += 1
          else if (ticket.details?.error === 'DeviceNotRegistered') gone.push(batch[index])
          else this.logger.warn(`push to one phone failed: ${ticket.message ?? 'unknown error'}`)
        })
      }
      if (gone.length > 0) await this.pushRepository.removeTokens(gone)
      return sent
    } catch (err) {
      this.logger.warn(`sendToUser failed (user=${userId}): ${String(err)}`)
      return 0
    }
  }

  private async sendBatch(tokens: string[], message: PushMessage): Promise<ExpoTicket[]> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    }
    const accessToken = process.env.EXPO_ACCESS_TOKEN
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`

    const res = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        tokens.map(to => ({
          to,
          title: message.title,
          body: message.body,
          data: message.data ?? {},
          sound: 'default',
        })),
      ),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      this.logger.warn(`Expo push answered ${res.status}: ${(await res.text()).slice(0, 300)}`)
      return []
    }
    const json = (await res.json()) as { data?: ExpoTicket[] }
    return json.data ?? []
  }
}
