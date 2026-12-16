import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import type { AuthenticatedRequest } from '../../common/types'
import { SearchConsoleService } from './search-console.service'

const DATE = /^\d{4}-\d{2}-\d{2}$/

@UseGuards(SupabaseAuthGuard)
@Controller('search-console')
export class SearchConsoleController {
  constructor(private readonly service: SearchConsoleService) {}

  /** Google searches the project's site showed up for, with clicks and position. */
  @Get('top-searches')
  topSearches(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('limit') limit: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    if (!projectId || !DATE.test(dateFrom ?? '') || !DATE.test(dateTo ?? '')) {
      throw new BadRequestException('projectId, dateFrom and dateTo (YYYY-MM-DD) are required')
    }
    const n = Math.min(Math.max(parseInt(limit ?? '50', 10) || 50, 1), 250)
    return this.service.topSearches(req.authUser.id, projectId, dateFrom, dateTo, n)
  }
}
