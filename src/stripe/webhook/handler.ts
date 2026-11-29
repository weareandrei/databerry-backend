import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common'
import Stripe from 'stripe'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { StripeRepository } from '../stripe.repository'
import { handleChargeEvent } from './events/charge-event'

@Injectable()
export class StripeWebhookService {
  private readonly logger = new Logger(StripeWebhookService.name)

  constructor(
    private readonly stripeRepository: StripeRepository,
    private readonly connectionsRepository: ConnectionsRepository,
  ) {}

  /**
   * Verify the `stripe-signature` header and parse the event. Throws a
   * 400 on a bad signature (Stripe won't retry a 4xx, which is what we
   * want for forged / misrouted requests) and a 500 when the endpoint
   * isn't configured (so Stripe retries once the secret is set instead
   * of the event being silently dropped).
   */
  verifyEvent(rawBody: Buffer, sig: string): Stripe.Event {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET
    if (!webhookSecret) {
      this.logger.error('  ✗ STRIPE_WEBHOOK_SECRET not set — cannot verify Stripe webhook')
      throw new InternalServerErrorException('Stripe webhook is not configured')
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY ?? '')

    try {
      return stripe.webhooks.constructEvent(rawBody, sig, webhookSecret)
    } catch (err) {
      this.logger.error(`Stripe signature verification failed: ${String(err)}`)
      throw new BadRequestException('Invalid Stripe signature')
    }
  }

  /**
   * Apply a verified event. Throws on processing failure so the
   * controller can answer 5xx and Stripe retries the delivery.
   */
  async processEvent(event: Stripe.Event): Promise<void> {
    this.logger.log(
      `Stripe webhook  id=${event.id}  type=${event.type}  account=${event.account ?? '(platform)'}`,
    )

    switch (event.type) {
      case 'charge.succeeded':
      case 'charge.updated':
      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge
        await handleChargeEvent(
          charge,
          event.account ?? null,
          {
            stripe: this.stripeRepository,
            connections: this.connectionsRepository,
          },
          this.logger,
        )
        return
      }
      default:
        return
    }
  }
}
