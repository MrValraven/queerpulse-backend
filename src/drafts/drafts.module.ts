import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DraftsController } from './drafts.controller';
import { DraftsService } from './drafts.service';
import { Draft } from './entities/draft.entity';
import { DraftsExportContributor } from './drafts-export-contributors';

@Module({
  imports: [TypeOrmModule.forFeature([Draft])],
  controllers: [DraftsController],
  providers: [DraftsService, DraftsExportContributor],
})
export class DraftsModule {}
