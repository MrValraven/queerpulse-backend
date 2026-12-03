import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { AdminMarketingMessagesController } from './admin-marketing-messages.controller';
import { MarketingMessage } from './entities/marketing-message.entity';
import { MarketingMessagesService } from './marketing-messages.service';

@Module({
  imports: [
    // `UserStaffRole` is read-only, and only for `RolesOrStaffGuard` on the
    // admin controller (same registration as `PressKitModule`).
    TypeOrmModule.forFeature([UserStaffRole, MarketingMessage]),
  ],
  controllers: [AdminMarketingMessagesController],
  providers: [MarketingMessagesService],
})
export class MarketingMessagesModule {}
