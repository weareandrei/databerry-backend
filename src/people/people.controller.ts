import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { RequiresDataAccess } from '../billing/data-access.guard'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import { SyncPeopleBody } from './people.schemas'
import { PeopleService } from './people.service'
import { PeopleSyncService } from './people-sync.service'
import { PeopleTimelineService } from './timeline/people-timeline.service'
import { PosthogIdentityService } from './live/posthog-identity.service'
import { PosthogRecordingsService } from './live/posthog-recordings.service'

/**
 * `GET /people` read surface for the cross-platform people graph
 * (Phase 1). All routes auth-guarded + user-scoped in the service.
 *
 *   GET /people?projectId=…&search=…&limit=…&autoResync=  → { people, isResyncing }
 *   GET /people/:id                            → person + identifiers
 *   GET /people/:id/events?limit=…             → person's timeline
 *   GET /people/:id/recordings                 → their PostHog session recordings
 *   GET /people/:id/recordings/:conn/:rec/sources        → the recording's blocks
 *   GET /people/:id/recordings/:conn/:rec/events?start&end → rrweb events of some blocks
 *
 * Write: `POST /people/sync` — populate the people index from all
 * project connections. Population otherwise happens server-side.
 */
@Controller('people')
@UseGuards(SupabaseAuthGuard)
export class PeopleController {
  constructor(
    private readonly peopleService: PeopleService,
    private readonly peopleSyncService: PeopleSyncService,
    private readonly peopleTimelineService: PeopleTimelineService,
    private readonly recordings: PosthogRecordingsService,
    private readonly identity: PosthogIdentityService,
  ) {}

  /**
   * "Sync people" — populate the project's people index from ALL its
   * people-source connections in one call. Backs the empty-state
   * button + the 3-dots menu item in the Users view. Body:
   * `{ projectId }`.
   */
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @RequiresDataAccess()
  @Post('sync')
  sync(@Req() req: AuthenticatedRequest, @ValidBody(SyncPeopleBody) body: SyncPeopleBody) {
    if (!body?.projectId) {
      throw new BadRequestException('projectId is required')
    }
    return this.peopleSyncService.syncNow(req.authUser.id, body.projectId)
  }

  /**
   * List a project's people (current state) plus `isResyncing`.
   *
   * With `autoResync` (default true) we check whether the project's people
   * data is stale and, if so, kick off a background resync — returning the
   * people we have NOW immediately and `isResyncing: true` so the frontend can
   * show a "refreshing…" state and poll until it flips to `false`. Pass
   * `autoResync=false` to read without ever triggering a sync.
   */
  @Get()
  async list(
    @Req() req: AuthenticatedRequest,
    @Query('projectId') projectId: string,
    @Query('search') search?: string,
    @Query('limit') limit?: string,
    @Query('autoResync') autoResync?: string,
  ) {
    if (!projectId) {
      throw new BadRequestException('projectId query param is required')
    }

    const people = await this.peopleService.listPeople(req.authUser.id, projectId, {
      search,
      limit: limit ? Number(limit) : undefined,
    })

    // Default on; only an explicit `autoResync=false` disables it.
    const shouldAutoResync = autoResync !== 'false'
    const isResyncing = shouldAutoResync
      ? await this.peopleSyncService.startResyncIfStale(req.authUser.id, projectId)
      : await this.peopleSyncService.isResyncing(req.authUser.id, projectId)

    const lastSyncedAt = await this.peopleSyncService.getLastSyncedAtForProject(
      req.authUser.id,
      projectId,
    )

    return { people, isResyncing, lastSyncedAt }
  }

  /**
   * Everything that happened in the project between `from` and `to` (ISO
   * timestamps, ≤ 93 days apart): visits, payments, sign-ups, custom
   * events, plus the people involved. Declared before `:id` so
   * "timeline" isn't read as a person id.
   */
  @Get('timeline')
  timeline(
    @Req() req: AuthenticatedRequest,
    @Query('projectId') projectId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.peopleTimelineService.getTimeline(req.authUser.id, projectId, from, to)
  }

  /** Who in the project has session recordings. Declared before `:id`, like `timeline`. */
  @Get('recordings')
  projectRecordings(@Req() req: AuthenticatedRequest, @Query('projectId') projectId: string) {
    if (!projectId) throw new BadRequestException('projectId is required')
    return this.recordings.projectSummary(req.authUser.id, projectId)
  }

  /** Why the project's PostHog gives no people, for the empty Users page. Declared before `:id`. */
  @Get('source-check')
  sourceCheck(@Req() req: AuthenticatedRequest, @Query('projectId') projectId: string) {
    if (!projectId) throw new BadRequestException('projectId is required')
    return this.identity.check(req.authUser.id, projectId)
  }

  @Get(':id')
  getOne(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.peopleService.getPerson(req.authUser.id, id)
  }

  @Get(':id/events')
  getEvents(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ) {
    return this.peopleService.getPersonEvents(req.authUser.id, id, {
      limit: limit ? Number(limit) : undefined,
    })
  }

  @Get(':id/recordings')
  listRecordings(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    return this.recordings.listForPerson(req.authUser.id, id)
  }

  @Get(':id/recordings/:connectionId/:recordingId/sources')
  recordingSources(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('connectionId') connectionId: string,
    @Param('recordingId') recordingId: string,
  ) {
    return this.recordings.sources(req.authUser.id, id, connectionId, recordingId)
  }

  @Get(':id/recordings/:connectionId/:recordingId/events')
  recordingEvents(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('connectionId') connectionId: string,
    @Param('recordingId') recordingId: string,
    @Query('start') start: string,
    @Query('end') end: string,
  ) {
    return this.recordings.events(req.authUser.id, id, connectionId, recordingId, Number(start), Number(end))
  }
}
