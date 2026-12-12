import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import { ValidBody } from '../../common/validation/zod.pipe'
import { VercelApiClient } from '../vercel-api.client'
import { ListVercelProjectsBody } from './connection.schemas'

/**
 * Lists the Vercel projects a token can see, for the connection picker.
 *
 * The token should travel in the POST body (`{ token }`) or the
 * `x-vercel-token` header — a `?token=` query param ends up in access
 * logs, proxies and browser history.
 */
@UseGuards(SupabaseAuthGuard)
@Controller('vercel/connection')
export class VercelConnectionController {
  @Post('projects')
  @HttpCode(HttpStatus.OK)
  async listProjects(
    @ValidBody(ListVercelProjectsBody) body: ListVercelProjectsBody,
    @Headers('x-vercel-token') headerToken: string | undefined,
  ) {
    return this.projectsFor(body.token ?? headerToken)
  }

  // TODO remove once frontend sends it in the body
  @Get('projects')
  async getProjects(
    @Headers('x-vercel-token') headerToken: string | undefined,
    @Query('token') queryToken: string | undefined,
  ) {
    return this.projectsFor(headerToken ?? queryToken)
  }

  private async projectsFor(token: string | undefined) {
    const trimmed = token?.trim()
    if (!trimmed) throw new BadRequestException('Missing Vercel token')
    const client = new VercelApiClient(trimmed)
    const projects = await client.listProjects()
    return { projects }
  }
}
