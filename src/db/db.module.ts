import {
  Global,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from './schema'

export type Db = PostgresJsDatabase<typeof schema>

/**
 * Direct Postgres access through Drizzle, next to the Supabase client.
 *
 * Use it for queries PostgREST makes awkward (joins, aggregates, more
 * than its 1000-row page). Connects with `DATABASE_URL` — Supabase →
 * Connect → "Transaction pooler" URI. That pooler doesn't support
 * prepared statements, hence `prepare: false`.
 *
 * Like the service-role Supabase client this bypasses RLS: every query
 * MUST filter by the caller's `user_id` itself.
 */
@Injectable()
export class DbService implements OnModuleDestroy {
  private readonly logger = new Logger(DbService.name)
  private client: ReturnType<typeof postgres> | null = null
  private db: Db | null = null

  /** The Drizzle instance; 503 with a clear message when not configured. */
  get(): Db {
    if (this.db) return this.db
    const url = process.env.DATABASE_URL
    if (!url) {
      this.logger.error('DATABASE_URL is not set — Drizzle queries are unavailable')
      throw new ServiceUnavailableException(
        'The server is missing its database connection (DATABASE_URL).',
      )
    }
    this.client = postgres(url, { prepare: false, max: 5, idle_timeout: 30 })
    this.db = drizzle(this.client, { schema })
    return this.db
  }

  async onModuleDestroy() {
    await this.client?.end({ timeout: 5 })
  }
}

@Global()
@Module({ providers: [DbService], exports: [DbService] })
export class DbModule {}
