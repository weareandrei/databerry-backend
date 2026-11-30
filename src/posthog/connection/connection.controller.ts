import {
  BadGatewayException,
  BadRequestException,
  Body,
  Controller,
  Logger,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import {
  assertSafePosthogHost,
  isPosthogCloudHost,
  POSTHOG_CLOUD_HOSTS,
  safeFetch,
  UnsafeUrlError,
} from '../../common/safe-outbound-url'
import { PHC_KEY_MESSAGE, rejectedKeyMessage } from './verify'
import { listScopedPosthogProjects } from './scoped-projects'

/**
 * One-shot project lookup used by the PostHog connection flow.
 *
 * The frontend posts the user's personal API key + region host BEFORE
 * the connection is saved. We hit `${host}/api/projects/` ourselves
 * (not the browser, so the key doesn't leak through CORS or browser
 * dev-tools network logs of arbitrary subdomains) and return a
 * trimmed list. The frontend renders that list in a picker — same UX
 * pattern as `vercel/connection/projects`.
 *
 * Why POST + body (vs. Vercel's GET + query): the personal API key
 * is sensitive enough that we'd rather not have it in URL access
 * logs. Behaviour is otherwise identical.
 */

interface ListProjectsBody {
  apiKey: string
  /** PostHog API host. Typically `https://us.posthog.com` or
   *  `https://eu.posthog.com`. Required — the frontend always picks
   *  one before submitting. */
  host: string
}

interface PosthogProjectRow {
  id: number
  name: string
  organization?: string
}

@UseGuards(SupabaseAuthGuard)
@Controller('posthog/connection')
export class PosthogConnectionController {
  private readonly logger = new Logger(PosthogConnectionController.name)

  @Post('projects')
  async listProjects(@Body() body: ListProjectsBody) {
    const apiKey = body.apiKey?.trim()
    if (!apiKey) throw new UnauthorizedException('Missing PostHog API key')
    if (!body.host?.trim()) throw new BadGatewayException('Missing PostHog host')

    // PostHog Cloud (us / eu / app) or a self-hosted https host on a public
    // address — never an internal one (see common/safe-outbound-url.ts).
    let host: string
    try {
      host = await assertSafePosthogHost(body.host)
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw new BadRequestException(`That PostHog host isn't allowed: ${err.message}`)
      }
      throw err
    }

    // The most common mix-up: PostHog shows the *project* API key
    // (`phc_…`, used by the tracking snippet) right on the project page,
    // but reading data needs a *personal* API key (`phx_…`).
    if (apiKey.startsWith('phc_')) {
      throw new UnauthorizedException(PHC_KEY_MESSAGE)
    }

    const res = await safeFetch(
      `${host}/api/projects/`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      { trustedHosts: POSTHOG_CLOUD_HOSTS },
    )

    if (!res.ok) {
      const responseBody = await res.json().catch(() => ({}))
      // Log the upstream payload server-side (trimmed); surface a clean
      // status to the client so we don't leak the response.
      this.logger.warn(
        `PostHog API ${res.status}: ${JSON.stringify(responseBody).slice(0, 300)}`,
      )
      // 401 / 403 → bad API key (or a key without read access on
      // Projects). Surfacing the two most common gotchas — typo in
      // the key, and region mismatch — in plain language so the
      // frontend can show this verbatim without a translation layer.
      if (res.status === 401 || res.status === 403) {
        // A key limited to specific projects can't use this org-wide list
        // but can read those projects one by one — list them that way.
        const scoped = await listScopedPosthogProjects(host, apiKey).catch(err => {
          this.logger.warn(`PostHog scoped-project fallback failed: ${String(err)}`)
          return null
        })
        if (scoped) return { projects: scoped }

        // PostHog's own reason (wrong key, missing scope, key limited to
        // other projects…) is the most useful thing we can show, so pass
        // it through after our checklist — but only from PostHog Cloud. A
        // self-hosted host is user-controlled, so its body is never echoed.
        const rawDetail = (responseBody as { detail?: unknown }).detail
        const detail =
          isPosthogCloudHost(host) && typeof rawDetail === 'string'
            ? ` PostHog says: "${rawDetail.slice(0, 300)}"`
            : ''
        throw new UnauthorizedException(rejectedKeyMessage(detail))
      }
      throw new BadGatewayException(
        "Couldn't reach PostHog. Give it a moment and try again — " +
          'if it keeps failing, the region might be wrong (US vs. EU).',
      )
    }

    const data = (await res.json()) as { results?: PosthogProjectRow[] }
    const projects = (data.results ?? []).map(p => ({
      id: String(p.id),
      name: p.name,
      organization: p.organization ?? null,
    }))
    return { projects }
  }
}
