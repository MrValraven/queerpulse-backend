import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PublicCopiesModule } from '../public-copies/public-copies.module';
import { PublicEligibilityModule } from '../public-eligibility/public-eligibility.module';
import { MemberPreferences } from './entities/member-preferences.entity';
import { PreferencesController } from './preferences.controller';
import { PreferencesService } from './preferences.service';
import { MemberPreferencesExportContributor } from './preferences-export-contributors';

@Module({
  imports: [
    TypeOrmModule.forFeature([MemberPreferences]),
    // Exports `PublicEligibilityService`: the server-side gate on turning the
    // public profile ON.
    PublicEligibilityModule,
    // `PublicCopiesService`: turning the public profile OFF drops its public
    // copies. Imports only `StorageModule`, so no cycle.
    PublicCopiesModule,
  ],
  controllers: [PreferencesController],
  providers: [PreferencesService, MemberPreferencesExportContributor],
  exports: [PreferencesService],
})
export class PreferencesModule {}
