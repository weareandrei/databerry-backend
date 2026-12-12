import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Params } from 'nestjs-pino'

/**
 * Structured logs (pino).
 *
 *   - Production: one JSON object per line — searchable/filterable in any
 *     log tool (level, context, requestId, userId, status, responseTime).
 *   - Local: the same through pino-pretty, colourised and readable.
 *
 * Every request gets an id (reuses an incoming `x-request-id` from the
 * proxy, else a new UUID), sent back as `x-request-id` and attached to
 * every log line written while handling it — so one request's story
 * can be pulled out of interleaved logs.
 *
 * Secrets never reach the logs: auth/cookie/signature headers are
 * redacted and the logged URL drops its query string (OAuth codes,
 * tokens).
 */
export function loggerConfig(env: NodeJS.ProcessEnv = process.env): Params {
  const production = env.NODE_ENV === 'production'
  const pretty = !production && canLoad('pino-pretty')

  return {
    pinoHttp: {
      level: env.LOG_LEVEL ?? (production ? 'info' : 'debug'),
      transport: pretty
        ? {
            target: 'pino-pretty',
            options: { singleLine: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
          }
        : undefined,
      genReqId(req: IncomingMessage, res: ServerResponse) {
        const incoming = req.headers['x-request-id']
        const id =
          typeof incoming === 'string' && /^[\w-]{8,128}$/.test(incoming) ? incoming : randomUUID()
        res.setHeader('x-request-id', id)
        return id
      },
      // Health checks every few seconds would drown the real traffic.
      autoLogging: { ignore: req => (req.url ?? '').startsWith('/health') },
      customLogLevel(_req, res, err) {
        if (err || res.statusCode >= 500) return 'error'
        if (res.statusCode >= 400) return 'warn'
        return 'info'
      },
      customProps(req) {
        const user = (req as IncomingMessage & { authUser?: { id?: string } }).authUser
        return user?.id ? { userId: user.id } : {}
      },
      serializers: {
        req(req: { id: string; method: string; url: string }) {
          return { id: req.id, method: req.method, path: req.url.split('?')[0] }
        },
        res(res: { statusCode: number }) {
          return { statusCode: res.statusCode }
        },
      },
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["stripe-signature"]',
          'res.headers["set-cookie"]',
        ],
        censor: '[redacted]',
      },
    },
  }
}

function canLoad(mod: string): boolean {
  try {
    require.resolve(mod)
    return true
  } catch {
    return false
  }
}
