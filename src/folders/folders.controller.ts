import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { FoldersService } from './folders.service'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import { CreateFolderBody, UpdateFolderBody } from './folders.schemas'

@Controller('folders')
@UseGuards(SupabaseAuthGuard)
export class FoldersController {
  constructor(private readonly foldersService: FoldersService) {}

  @Get()
  getAll(@Req() req: AuthenticatedRequest) {
    return this.foldersService.getFolders(req.authUser.id)
  }

  @Get(':id')
  getOne(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.foldersService.getFolderById(id, req.authUser.id)
  }

  @Post()
  create(@ValidBody(CreateFolderBody) dto: CreateFolderBody, @Req() req: AuthenticatedRequest) {
    return this.foldersService.createFolder(dto, req.authUser.id)
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(UpdateFolderBody) dto: UpdateFolderBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.foldersService.updateFolder(id, dto, req.authUser.id)
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.foldersService.deleteFolder(id, req.authUser.id)
  }
}
