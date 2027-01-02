import {
  BadRequestException,
    Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common'
import { createHash, randomBytes } from 'crypto'
import { PosthogCredentialsService } from '../posthog/connection/credentials'
import { StripeBackfillService } from '../stripe/sync/backfill.service'
import { encryptForUser } from '../common/crypto/encryption'
import { validateMcpConnection } from '../mcp/mcp-validate'
import {
  assertSafeOutboundUrl,
  assertSafePosthogHost,
  UnsafeUrlError,
} from '../common/safe-outbound-url'
import { OwnershipService } from '../common/ownership.service'
import { ConnectionsRepository } from './connections.repository'
import { isInProjectScope } from './connection-scope'
import { PlanLimitsService } from './plan-limits'
import { verifyPosthogProjectAccess } from '../posthog/connection/verify'
import { VercelApiClient } from '../vercel/vercel-api.client'
import { resolvePolarOrganization } from '../polar-revenue/polar-revenue.service'
import { isMissingSchemaError } from '../common/schema-compat'
import { startOfUtcDay, WEBHOOK_DAILY_LIMIT } from '../webhooks/webhook-event'

/** A joined row: PostgREST gives an object or a one-item array, depending on the key. */
function firstJoined<T>(joined: unknown): T | null {
  return ((Array.isArray(joined) ? joined[0] : joined) as T | undefined) ?? null
}

/**
 * A validated type config, ready to write once the base row exists.
 * `table` is the credential table `insert` writes to (used for rollback).
 */
interface PreparedTypeConfig {
  table: string
  insert: (connectionId: string) => PromiseLike<{ error: { message: string } | null }>
  /** Side effects to start only once the connection fully exists. */
  afterCreate?: () => void
}

export interface CreateConnectionDto {
  name: string
  type: string
  // projectId: null / undefined = "Common" (shared across all projects).
  // A non-null UUID scopes the connection to a single project.
  projectId?: string | null
  config?: Record<string, unknown> // type-specific credentials (e.g. apiKey, projectId)
}

export interface UpdateConnectionDto {
  name?: string
}

export interface UpdateConnectionProjectDto {
  projectId: string | null
}

@Injectable()
export class ConnectionsService {
  // Every Supabase failure path used to throw a raw `new Error(error.message)`
  // with no log line, so when a connection-create silently 500'd in
  // production the only artifact was an opaque message in the
  // frontend toast. Adding a `Logger.warn` immediately before each
  // throw gives us a server-side audit trail (operation name + user
  // + raw Supabase error) while still surfacing a sanitized message
  // to the client.
  private readonly logger = new Logger(ConnectionsService.name)

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly posthogCredentialsService: PosthogCredentialsService,
    private readonly stripeBackfillService: StripeBackfillService,
    private readonly ownership: OwnershipService,
    private readonly planLimits: PlanLimitsService,
  ) {}

  /**
   * All of the user's connections, or — with `projectId` — the ones the
   * project's Connections page lists: scoped to it or Common ('list' in
   * connection-scope.ts).
   */
  async getConnections(userId: string, projectId?: string) {
    if (projectId) await this.ownership.assertProject(projectId, userId)
    const { data, error } = await this.connectionsRepository.findByUserIdWithJoins(userId)

    if (error) {
      this.logger.warn(`getConnections failed for user ${userId}: ${error.message}`)
      throw new Error(error.message)
    }
    const rows = projectId
      ? data.filter(row => isInProjectScope(row.project_id as string | null, projectId, 'list'))
      : data
    return this.present(rows)
  }

  async getConnectionById(connectionId: string, userId: string) {
    const { data, error } = await this.connectionsRepository.findByIdWithJoins(
      connectionId,
      userId,
    )

    if (error || !data) throw new NotFoundException('Connection not found')
    return (await this.present([data]))[0]
  }

  async createConnection(dto: CreateConnectionDto, userId: string) {
    // A project-scoped connection must target one of the user's own
    // projects (service-role client: RLS won't stop a foreign id).
    if (dto.projectId) await this.ownership.assertProject(dto.projectId, userId)

    // User-supplied URLs are checked BEFORE the base row is inserted, so a
    // rejected URL can't leave an orphan connection behind.
    await this.assertSafeConfigUrls(dto.type, dto.config)

    // Validate the type config (required fields, live key / server checks)
    // BEFORE writing anything: a rejected key used to leave a base
    // `connections` row with no credentials, which still counted towards
    // plan limits. Nothing below this line runs unless the config is good.
    // The plan's allowance for this type is checked here, not only in the
    // app: a direct API call could otherwise add connections past it.
    await this.planLimits.assertCanAddConnection(userId, dto.type)
    // Always prepared (the body schema only allows types created here), so
    // a missing config is a 400 instead of a connection without credentials.
    const prepared = await this.prepareTypeConfig(dto.type, dto.config ?? {}, userId)

    // 1. Insert base connection record
    // project_id: null ⇒ "Common" (shared across all projects).
    const { data, error } = await this.connectionsRepository.insert({
      name: dto.name,
      type: dto.type,
      user_id: userId,
      project_id: dto.projectId ?? null,
    })

    if (error) {
      this.logger.warn(
        `createConnection: base insert failed (type=${dto.type}, user=${userId}): ${error.message}`,
      )
      throw new Error(error.message)
    }
    const connectionId = data.id as string

    // 2. Insert the type-specific row. Any failure from here on removes
    // what was written, so a failed create never leaves a row behind.
    try {
      if (prepared) {
        const { error: typeErr } = await prepared.insert(connectionId)
        if (typeErr) {
          this.logger.warn(
            `createConnection: ${prepared.table} insert failed (connection=${connectionId}): ${typeErr.message}`,
          )
          throw new InternalServerErrorException("Couldn't save the connection's settings. Please try again.")
        }
      }
      // Re-fetch with join so webhookId is included in the response
      const created = await this.getConnectionById(connectionId, userId)
      prepared?.afterCreate?.()
      return created
    } catch (err) {
      await this.rollbackCreate(connectionId, prepared?.table ?? null)
      throw err
    }
  }

  /** Best-effort removal of a half-created connection (type row first, then base). */
  private async rollbackCreate(connectionId: string, table: string | null): Promise<void> {
    try {
      if (table) {
        const { error } = await this.connectionsRepository.deleteTypeRow(table, connectionId)
        if (error) this.logger.warn(`rollback: ${table} delete failed (connection=${connectionId}): ${error.message}`)
      }
      const { error } = await this.connectionsRepository.deleteById(connectionId)
      if (error) this.logger.warn(`rollback: base delete failed (connection=${connectionId}): ${error.message}`)
    } catch (err) {
      this.logger.error(`rollback of connection ${connectionId} threw: ${String(err)}`)
    }
  }

  async updateConnection(connectionId: string, dto: UpdateConnectionDto, userId: string) {
    const { data, error } = await this.connectionsRepository.updateName(
      connectionId,
      userId,
      dto.name!,
    )

    if (error || !data) throw new NotFoundException('Connection not found')
    return this.toCamel(data)
  }

  async updateConnectionProject(
    connectionId: string,
    dto: UpdateConnectionProjectDto,
    userId: string,
  ) {
    // projectId === null ⇒ move to "Common" (shared across projects).
    // A non-null target must be one of the user's own projects.
    if (dto.projectId) await this.ownership.assertProject(dto.projectId, userId)
    const { data, error } = await this.connectionsRepository.updateProjectId(
      connectionId,
      userId,
      dto.projectId,
    )

    if (error || !data) throw new NotFoundException('Connection not found')
    // Re-fetch with joins so the full shape (webhookId, gaPropertyName, …) is
    // returned — same as createConnection.
    return this.getConnectionById(connectionId, userId)
  }

  async deleteConnection(connectionId: string, userId: string) {
    const { error } = await this.connectionsRepository.delete(connectionId, userId)

    if (error) {
      this.logger.warn(
        `deleteConnection failed (id=${connectionId}, user=${userId}): ${error.message}`,
      )
      throw new Error(error.message)
    }
  }

  async getPosthogEventDefinitions(connectionId: string, userId: string) {
    return this.posthogCredentialsService.getEventDefinitions(connectionId, userId)
  }

  async createWebhookKey(connectionId: string, name: string, userId: string) {
    // Verify connection belongs to user
    await this.getConnectionById(connectionId, userId)

    const rawKey = 'kwh_' + randomBytes(16).toString('hex')
    const keyHash = createHash('sha256').update(rawKey).digest('hex')
    const keyPrefix = rawKey.slice(0, 12)

    const { data, error } = await this.connectionsRepository.insertWebhookKey({
      connection_id: connectionId,
      name,
      key_hash: keyHash,
      key_prefix: keyPrefix,
    })

    if (error) {
      this.logger.warn(
        `createWebhookKey insert failed (connection=${connectionId}): ${error.message}`,
      )
      throw new Error(error.message)
    }

    return {
      id: data.id,
      name: data.name,
      keyPrefix: data.key_prefix,
      createdAt: data.created_at,
      key: rawKey, // returned ONCE only
    }
  }

  async getWebhookKeys(connectionId: string, userId: string) {
    await this.getConnectionById(connectionId, userId)

    const { data, error } =
      await this.connectionsRepository.findWebhookKeysByConnectionId(connectionId)

    if (error) {
      this.logger.warn(
        `getWebhookKeys failed (connection=${connectionId}): ${error.message}`,
      )
      throw new Error(error.message)
    }
    return data.map(row => ({
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      revokedAt: row.revoked_at,
      createdAt: row.created_at,
    }))
  }

  async revokeWebhookKey(connectionId: string, keyId: string, userId: string) {
    await this.getConnectionById(connectionId, userId)

    const { error } = await this.connectionsRepository.revokeWebhookKey(
      connectionId,
      keyId,
      new Date().toISOString(),
    )

    if (error) {
      this.logger.warn(
        `revokeWebhookKey failed (connection=${connectionId}, key=${keyId}): ${error.message}`,
      )
      throw new Error(error.message)
    }
  }

  /**
   * A webhook's recent events, today's use of the daily limit, and whether
   * it sends phone notifications. Before scripts/2026-12-webhook-events.sql
   * runs: no events, and `ready: false` so the app can say so.
   */
  async getWebhookEvents(connectionId: string, userId: string, limit: number) {
    await this.getConnectionById(connectionId, userId)

    const [events, today, settings] = await Promise.all([
      this.connectionsRepository.findWebhookEvents(connectionId, limit),
      this.connectionsRepository.countWebhookEventsSince(connectionId, startOfUtcDay()),
      this.connectionsRepository.findWebhookSettings(connectionId),
    ])

    const firstError = events.error ?? today.error ?? settings.error
    if (firstError && !isMissingSchemaError(firstError)) {
      this.logger.warn(`getWebhookEvents failed (connection=${connectionId}): ${firstError.message}`)
      throw new InternalServerErrorException("Couldn't load this webhook's events. Please try again.")
    }
    const ready = !events.error && !today.error

    return {
      ready,
      events: (events.data ?? []).map(row => ({
        id: row.id as string,
        event: row.event as string,
        title: (row.title as string | null) ?? null,
        value: row.value == null ? null : Number(row.value),
        currency: (row.currency as string | null) ?? null,
        properties: (row.properties as Record<string, unknown> | null) ?? {},
        createdAt: row.created_at as string,
      })),
      usage: { today: today.count ?? 0, limit: WEBHOOK_DAILY_LIMIT },
      pushNotifications:
        (settings.data as { push_notifications?: boolean | null } | null)?.push_notifications !== false,
    }
  }

  async updateWebhookSettings(
    connectionId: string,
    userId: string,
    patch: { pushNotifications: boolean },
  ) {
    const connection = await this.getConnectionById(connectionId, userId)
    if (connection.type !== 'webhook') throw new NotFoundException('Webhook not found')

    const { error } = await this.connectionsRepository.updateWebhookPushNotifications(
      connectionId,
      patch.pushNotifications,
    )
    if (error) {
      this.logger.warn(`updateWebhookSettings failed (connection=${connectionId}): ${error.message}`)
      if (isMissingSchemaError(error)) {
        throw new BadRequestException(
          'Notifications need a database update first (scripts/2026-12-webhook-events.sql).',
        )
      }
      throw new InternalServerErrorException("Couldn't save the setting. Please try again.")
    }
    return { pushNotifications: patch.pushNotifications }
  }

  /**
   * SSRF guard for user-supplied URLs (see common/safe-outbound-url.ts).
   * Normalises `config.host` for PostHog in place; 400 on a rejected URL.
   */
  private async assertSafeConfigUrls(type: string, config: Record<string, unknown> | undefined) {
    try {
      if (type === 'posthog' && config) {
        config.host = await assertSafePosthogHost(
          (config.host as string | undefined) ?? 'https://app.posthog.com',
        )
      } else if (type === 'mcp' && typeof config?.serverUrl === 'string' && config.serverUrl.trim()) {
        await assertSafeOutboundUrl(config.serverUrl.trim())
      }
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw new BadRequestException(`That URL isn't allowed: ${err.message}`)
      }
      throw err
    }
  }

  /**
   * Validate a create request's type-specific config and return how to
   * write it — without writing anything. Throws a 4xx with a message the
   * UI can show verbatim when the config is incomplete or rejected by the
   * provider (bad key, unknown project, unreachable MCP server, …).
   */
  private async prepareTypeConfig(
    type: string,
    config: Record<string, unknown>,
    userId: string,
  ): Promise<PreparedTypeConfig | null> {
    if (type === 'posthog') {
      const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : ''
      const projectId = config.projectId != null ? String(config.projectId).trim() : ''
      const host = (config.host as string | undefined) ?? 'https://app.posthog.com'
      if (!apiKey) throw new BadRequestException('A PostHog personal API key is required.')
      if (!projectId) throw new BadRequestException('Pick the PostHog project to connect.')
      await verifyPosthogProjectAccess(host, apiKey, projectId)
      return {
        table: 'connections_posthog',
        // Encrypt the api_key with the per-user envelope before write.
        // See `common/crypto/encryption.ts` for the algorithm rationale.
        insert: connectionId =>
          this.connectionsRepository.insertPosthog({
            connection_id: connectionId,
            api_key: encryptForUser(apiKey, userId),
            project_id: projectId,
            host,
          }),
      }
    }

    if (type === 'webhook') {
      return {
        table: 'connections_webhook',
        insert: connectionId => this.connectionsRepository.insertWebhook(connectionId),
      }
    }

    if (type === 'stripe_manual') {
      // Resolve the Stripe account ID first so the row links to stripe_accounts
      // immediately. This also validates the API key (a bad key surfaces here
      // rather than later during backfill, with a cleaner error path).
      const apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : ''
      if (!apiKey) {
        throw new BadRequestException('Stripe API key is required to create this connection.')
      }

      // Pre-flight prefix check — catches the most common copy-paste
      // mistake (publishable key in the secret-key field) BEFORE we
      // hit Stripe. The /v1/account call below would catch it too,
      // but with a less actionable message; this short-circuit names
      // the exact gotcha. Valid prefixes per Stripe docs: `sk_*` for
      // standard secret keys, `rk_*` for restricted keys.
      if (apiKey.startsWith('pk_')) {
        this.logger.warn(
          `Stripe Manual connection rejected: publishable key prefix (pk_) detected`,
        )
        throw new BadRequestException(
          "That looks like a Publishable key (starts with `pk_`). Stripe needs a Secret key " +
            'for read access — either a Restricted key (`rk_*`, recommended) or a standard ' +
            'Secret key (`sk_*`). Get one from dashboard.stripe.com → Developers → API keys.',
        )
      }
      if (apiKey.startsWith('whsec_')) {
        this.logger.warn(
          `Stripe Manual connection rejected: webhook secret prefix (whsec_) detected`,
        )
        throw new BadRequestException(
          "That looks like a webhook signing secret (starts with `whsec_`). We need a " +
            'Restricted key (`rk_*`) or Secret key (`sk_*`) instead. Create one in ' +
            'dashboard.stripe.com → Developers → API keys.',
        )
      }
      if (!apiKey.startsWith('sk_') && !apiKey.startsWith('rk_')) {
        this.logger.warn(
          `Stripe Manual connection rejected: unrecognised key prefix`,
        )
        throw new BadRequestException(
          "This doesn't look like a Stripe Secret or Restricted key. Valid keys start with " +
            '`sk_` or `rk_`. Create one at dashboard.stripe.com → Developers → API keys.',
        )
      }

      // Now hand off to /v1/account. If the key is structurally
      // valid but rejected (rotated, deleted, scoped wrong), the
      // getter throws `UnauthorizedException` with Stripe's own
      // error message — also user-readable.
      let accountRow
      try {
        accountRow = await this.stripeBackfillService.resolveAccountFromApiKey(apiKey)
      } catch (err) {
        // Surface a tighter framing than Stripe's raw "Invalid API Key
        // provided" — most users hitting this case rotated a key and
        // pasted the old one.
        const message =
          err instanceof Error && err.message
            ? `Stripe didn't accept this key: ${err.message}. Double-check it's the most recent version (rotating a key invalidates the old one).`
            : "Stripe didn't accept this key. Double-check it's correct and try again."
        this.logger.warn(`Stripe Manual /v1/account failed: ${String(err)}`)
        throw new BadRequestException(message)
      }

      // ORDER MATTERS. The credential row FKs into `stripe_accounts.id`,
      // so the parent row must exist first — otherwise the insert
      // explodes with `connections_stripe_manual_stripe_account_id_fkey`.
      // The upsert is idempotent and holds no credentials, so doing it
      // before the connection exists can't leave anything user-visible
      // behind if a later step fails.
      await this.stripeBackfillService.upsertAccountRow(accountRow)
      const stripeAccountId = accountRow.id

      return {
        table: 'connections_stripe_manual',
        // Encrypt the api_key with the per-user envelope. The plaintext
        // key was just validated against /v1/account above.
        insert: connectionId =>
          this.connectionsRepository.insertStripeManual({
            connection_id: connectionId,
            api_key: encryptForUser(apiKey, userId),
            stripe_account_id: stripeAccountId,
          }),
        // Fire-and-forget, once the credential row is in place (the sync
        // looks credentials up by account). First-time accounts get a full
        // 90-day backfill; accounts already linked via another connection
        // get a gap-fill from `last_synced_at` to now — the bare
        // `kickBackfill` short-circuits in the already-complete case and
        // was the source of the "I reconnected but my dashboard is still
        // $0" bug.
        afterCreate: () => this.stripeBackfillService.kickBackfillOnConnect(stripeAccountId),
      }
    }

    if (type === 'polar') {
      const accessToken = typeof config.accessToken === 'string' ? config.accessToken.trim() : ''
      if (!accessToken) throw new BadRequestException('A Polar organization access token is required.')
      let org: { id: string; name: string }
      try {
        org = await resolvePolarOrganization(accessToken)
      } catch (err) {
        this.logger.warn(`Polar token check failed: ${String(err)}`)
        throw new BadRequestException(
          err instanceof Error && err.message ? err.message : "Polar didn't accept this token.",
        )
      }
      return {
        table: 'connections_polar',
        insert: connectionId =>
          this.connectionsRepository.insertPolar({
            connection_id: connectionId,
            access_token: encryptForUser(accessToken, userId),
            organization_id: org.id,
            organization_name: org.name,
          }),
      }
    }

    if (type === 'vercel') {
      const apiToken = typeof config.apiToken === 'string' ? config.apiToken.trim() : ''
      if (!apiToken) throw new BadRequestException('A Vercel access token is required.')
      try {
        await new VercelApiClient(apiToken).listProjects()
      } catch (err) {
        // The client's messages are user-readable; re-throw as 400 (a 401
        // from our API would read as "your Foxpanel session expired").
        if (err instanceof UnauthorizedException) throw new BadRequestException(err.message)
        throw err
      }
      return {
        table: 'connections_vercel',
        // Encrypt the api_token with the per-user envelope before write.
        insert: connectionId =>
          this.connectionsRepository.insertVercel({
            connection_id: connectionId,
            api_token: encryptForUser(apiToken, userId),
            project_id: config.projectId,
            project_name: config.projectName,
          }),
      }
    }

    if (type === 'mcp') {
      // MCP connections are generic: name + URL + (none / bearer /
      // custom-header) auth + optional extra headers. We validate
      // against the live server BEFORE persisting so users get an
      // immediate "this works" / "this doesn't work because X" rather
      // than a silent half-broken connection. Validation runs MCP's
      // `initialize` + `tools/list` handshake — see `mcp/mcp-validate.ts`.
      const serverUrl = (config.serverUrl as string | undefined)?.trim()
      const authType = config.authType as 'none' | 'bearer' | 'custom_header' | undefined
      const authCredential = (config.authCredential as string | undefined) ?? null
      const authHeaderName = (config.authHeaderName as string | undefined)?.trim() || null
      const extraHeaders =
        (config.extraHeaders as Record<string, string> | undefined) ?? null

      if (!serverUrl) {
        throw new BadRequestException('MCP server URL is required.')
      }
      if (!authType || !['none', 'bearer', 'custom_header'].includes(authType)) {
        throw new BadRequestException(
          `Unknown MCP auth type "${String(authType)}". Use 'none', 'bearer', or 'custom_header'.`,
        )
      }
      // Shape checks mirror the SQL CHECK constraint — catch them
      // here so the error is actionable instead of a generic DB
      // constraint violation.
      if (authType === 'bearer' && !authCredential) {
        throw new BadRequestException('MCP bearer auth requires a token.')
      }
      if (authType === 'custom_header' && (!authCredential || !authHeaderName)) {
        throw new BadRequestException(
          'MCP custom-header auth requires both a header name and a value.',
        )
      }

      try {
        await validateMcpConnection({
          serverUrl,
          authType,
          authCredential,
          authHeaderName,
          extraHeaders,
        })
      } catch (err) {
        // Log the raw error for ops (URL is OK to log; secrets are not
        // in the message because `validateMcpConnection` never echoes
        // credentials back into errors). Re-throw as 400 so the user
        // sees the same message the validator produced.
        const message = err instanceof Error ? err.message : String(err)
        this.logger.warn(
          `MCP validate failed (user=${userId}, url=${serverUrl}): ${message}`,
        )
        throw new BadRequestException(message)
      }

      // Encrypt the credential material with the per-user envelope (same
      // as every other credential table here).
      return {
        table: 'connections_mcp',
        insert: connectionId =>
          this.connectionsRepository.insertMcp({
            connection_id: connectionId,
            server_url: serverUrl,
            auth_type: authType,
            auth_credential:
              authCredential != null ? encryptForUser(authCredential, userId) : null,
            auth_header_name: authHeaderName,
            extra_headers:
              extraHeaders != null
                ? encryptForUser(JSON.stringify(extraHeaders), userId)
                : null,
          }),
      }
    }

    // calendly / google_analytics / sentry / stripe: credentials are
    // written by their OAuth callbacks, not here — nothing to prepare.
    return null
  }

  /**
   * Rows as the client sees them, plus `stripeTestMode`: Stripe keeps test
   * data under its own dashboard URLs, so "Check in Stripe" has to know.
   */
  private async present(rows: Record<string, unknown>[]) {
    const connections = rows.map(row => this.toCamel(row))
    const accountIds = connections.flatMap(c => c.stripeAccountId ?? [])
    if (accountIds.length === 0) return connections

    const { data, error } = await this.connectionsRepository.findStripeAccountModes(accountIds)
    // Only affects a link, so never fail the list over it.
    if (error) this.logger.warn(`Stripe account mode lookup failed: ${error.message}`)
    const testAccounts = new Set((data ?? []).filter(a => a.livemode === false).map(a => a.id))
    return connections.map(c => ({
      ...c,
      stripeTestMode: c.stripeAccountId != null && testAccounts.has(c.stripeAccountId),
    }))
  }

  private toCamel(row: Record<string, unknown>) {
    // Supabase may return one-to-one embedded resources as a plain object (not array)
    // when a unique constraint exists on the FK column. Handle both shapes defensively.
    const webhookRaw = row.connections_webhook
    const webhookRow = Array.isArray(webhookRaw)
      ? (webhookRaw as { webhook_id: string }[])[0]
      : (webhookRaw as { webhook_id: string } | null)

    const gaRaw = row.connections_google_analytics
    const gaRow = Array.isArray(gaRaw)
      ? (gaRaw as { property_id: string | null; property_name: string | null }[])[0]
      : (gaRaw as { property_id: string | null; property_name: string | null } | null)

    const vercelRaw = row.connections_vercel
    const vercelRow = Array.isArray(vercelRaw)
      ? (vercelRaw as { project_name: string | null }[])[0]
      : (vercelRaw as { project_name: string | null } | null)

    // MCP-specific surface: only `server_url` + `auth_type` (no
    // credentials) are joined in, so the connection list can render
    // a row per MCP server without ever round-tripping the encrypted
    // token to the client.
    const mcpRaw = row.connections_mcp
    const mcpRow = Array.isArray(mcpRaw)
      ? (mcpRaw as { server_url: string; auth_type: string }[])[0]
      : (mcpRaw as { server_url: string; auth_type: string } | null)

    // Where this connection lives at the provider, so a widget can link to the
    // same data there. Ids only; the credentials in these tables never leave.
    const posthogRow = firstJoined<{ project_id: string | number; host: string | null }>(
      row.connections_posthog,
    )
    const stripeRow =
      firstJoined<{ stripe_account_id: string | null }>(row.connections_stripe) ??
      firstJoined<{ stripe_account_id: string | null }>(row.connections_stripe_manual)
    const sentryRow = firstJoined<{ org_slug: string | null }>(row.connections_sentry)

    return {
      id: row.id,
      name: row.name,
      type: row.type,
      userId: row.user_id,
      // project_id is nullable in the DB — null == "Common" (shared across
      // all of this user's projects). Non-null scopes to a single project.
      projectId: (row.project_id as string | null) ?? null,
      createdAt: row.created_at,
      webhookId: webhookRow?.webhook_id ?? null,
      gaPropertyId: gaRow?.property_id ?? null,
      gaPropertyName: gaRow?.property_name ?? null,
      vercelProjectName: vercelRow?.project_name ?? null,
      mcpServerUrl: mcpRow?.server_url ?? null,
      mcpAuthType: mcpRow?.auth_type ?? null,
      posthogHost: posthogRow?.host ?? null,
      posthogProjectId: posthogRow?.project_id != null ? String(posthogRow.project_id) : null,
      stripeAccountId: stripeRow?.stripe_account_id ?? null,
      sentryOrgSlug: sentryRow?.org_slug ?? null,
      // Health (scripts/2026-12-connection-health.sql). The list query
      // selects `*`, so these are simply null until the script is applied.
      status: (row.status as string | null | undefined) ?? null,
      lastError: (row.last_error as string | null | undefined) ?? null,
      lastOkAt: (row.last_ok_at as string | null | undefined) ?? null,
      lastErrorAt: (row.last_error_at as string | null | undefined) ?? null,
    }
  }
}
