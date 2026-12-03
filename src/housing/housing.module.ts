import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminQueueNotificationsModule } from '../admin-queue-notifications/admin-queue-notifications.module';
import { AffirmingPledgeModule } from '../affirming-pledge/affirming-pledge.module';
import { ModerationModule } from '../moderation/moderation.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CoopJoinRequest } from './entities/coop-join-request.entity';
import { HousingCoop } from './entities/housing-coop.entity';
import { HousingController } from './housing.controller';
import { HousingService } from './housing.service';
import { CoopJoinRequestsExportContributor } from './housing-export-contributors';

@Module({
  imports: [
    TypeOrmModule.forFeature([HousingCoop, CoopJoinRequest]),
    // Mandatory LGBTQ+ affirming pledge gate (coop join when
    // the applicant is a signed-in member).
    AffirmingPledgeModule,
    // `NotificationsService`: tells the APPLICANT what a reviewer decided about
    // their own co-op application (PRD-242), the other half of the queue
    // notification below.
    NotificationsModule,
    // `AdminQueueNotificationsService`: tells the co-op join-request queue's
    // reviewers when `createJoinRequest` lands a new application.
    AdminQueueNotificationsModule,
    // `ModAuditService` (ENG-490): co-op delete and join-request triage record
    // the acting admin. Plain import: the `ModerationModule` graph contains no
    // housing module.
    ModerationModule,
  ],
  controllers: [HousingController],
  providers: [HousingService, CoopJoinRequestsExportContributor],
  exports: [HousingService],
})
export class HousingModule {}
