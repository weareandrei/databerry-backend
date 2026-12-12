import { Controller, Get, HttpCode, Res } from '@nestjs/common'
import { SkipThrottle } from '@nestjs/throttler'
import { sql } from 'drizzle-orm'
import type { Response } from 'express'
import { DbService } from '../db/db.module'
import { JobsService } from '../jobs/jobs.service'
import { SupabaseService } from '../supabase/supabase.service'

type Check = { ok: boolean; ms: number; error?: string }

const TIMEOUT_MS = 3000

/**
 * Public, unauthenticated health endpoints for the host / load balancer /
 * uptime monitor. They reveal nothing beyond up/down per dependency.
 *
 *   GET /health        liveness — the process is up and serving. Cheap;
 *                      point the platform's restart check here.
 *   GET /health/ready  readiness — the database and Supabase answer.
 *                      503 when one doesn't; point the uptime monitor /
 *                      traffic routing here.
 */
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DbService,
    private readonly supabase: SupabaseService,
    private readonly jobs: JobsService,
  ) {}

  @Get()
  @HttpCode(200)
  live() {
    return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) }
  }

  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response) {
    const [database, supabase] = await Promise.all([
      timed(async () => {
        if (!process.env.DATABASE_URL) throw new Error('not configured')
        await this.db.get().execute(sql`select 1`)
      }),
      timed(async () => {
        const { error } = await this.supabase
          .getClient()
          .from('projects')
          .select('id', { head: true, count: 'planned' })
          .limit(1)
        if (error) throw new Error(error.message)
      }),
    ])
    const ok = database.ok && supabase.ok
    res.status(ok ? 200 : 503)
    return {
      status: ok ? 'ok' : 'degraded',
      checks: { database, supabase },
      jobQueue: this.jobs.durable ? 'durable' : 'in-process',
    }
  }
}

async function timed(fn: () => Promise<void>): Promise<Check> {
  const started = Date.now()
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS)
      }),
    ])
    return { ok: true, ms: Date.now() - started }
  } catch (err) {
    // Category only — no connection strings or driver detail on a public route.
    const message = err instanceof Error ? err.message : ''
    const error = /timed out|not configured/.test(message) ? message : 'unavailable'
    return { ok: false, ms: Date.now() - started, error }
  } finally {
    clearTimeout(timer)
  }
}
