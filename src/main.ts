import 'dotenv/config'
import { NestFactory } from '@nestjs/core'
import { AppModule } from './app.module'
import { Logger } from '@nestjs/common'

async function bootstrap() {
  const logger = new Logger('Bootstrap')

  // Production skips debug / verbose: those lines carry request detail
  // (HogQL, payload shapes) that's useful locally and noise or worse in
  // production logs.
  const isProduction = process.env.NODE_ENV === 'production'
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
    logger: isProduction
      ? ['fatal', 'error', 'warn', 'log']
      : ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'],
  })
  app.enableShutdownHooks()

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
  })

  const port = process.env.PORT ?? 3001
  await app.listen(port)

  logger.log(`Backend running on port ${port}`)
}

bootstrap()
