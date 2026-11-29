import { Module } from '@nestjs/common'
import { FoldersController } from './folders.controller'
import { FoldersService } from './folders.service'
import { FoldersRepository } from './folders.repository'
import { OwnershipService } from '../common/ownership.service'

@Module({
  controllers: [FoldersController],
  providers: [FoldersRepository, FoldersService, OwnershipService],
})
export class FoldersModule {}
