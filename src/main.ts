// Must stay first: loads .env and starts error tracking before anything else.
import './instrument'
import { Logger as NestLogger } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { Logger } from 'nestjs-pino'
import { AppModule } from './app.module'
import { checkEnv } from './config/env'

async function bootstrap() {
  const boot = new NestLogger('Bootstrap')

  // Refuse to start on a broken environment — one message listing every
  // problem beats a 500 on whichever request first needs the missing value.
  const env = checkEnv()
  for (const warning of env.warnings) boot.warn(warning)
  if (env.errors.length > 0) {
    boot.error(`Invalid environment:\n  - ${env.errors.join('\n  - ')}`)
    process.exit(1)
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    bufferLogs: true,
  })
  app.useLogger(app.get(Logger))
  app.enableShutdownHooks()

  // Behind the host's proxy / load balancer: take the client IP from the
  // first X-Forwarded-For hop, so rate limits apply per visitor rather
  // than to the proxy. TRUST_PROXY=0 when the server is exposed directly.
  app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1))

  // FRONTEND_URL may be a single URL or a comma-separated list — lets us
  // allowlist both the bare apex ("https://databerry.app") and the www
  // subdomain ("https://www.databerry.app") from the same env var, which
  // the browser treats as distinct origins for CORS purposes.
  //
  // For server-issued redirects (OAuth callbacks) only the FIRST entry is
  // used — see `common/frontend-url.ts`. Put the canonical host first.
  const extraOrigins = (process.env.FRONTEND_URL ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

  app.enableCors({
    origin: ['http://localhost:3000', 'http://localhost:3001', ...extraOrigins],
    credentials: true,
    exposedHeaders: ['x-request-id'],
  })

  // 3008 locally, always: Google and the other sign-ins are told to come back here.
  const port = process.env.PORT ?? 3008
  await app.listen(port)

  boot.log(`Backend running on port ${port}`)
}

bootstrap().catch(err => {
  console.error('Failed to start', err)
  process.exit(1)
})
