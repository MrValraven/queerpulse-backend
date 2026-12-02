import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { codedErrorBody } from '../common/coded-error';
import {
  lockPendingSubmission,
  normalisedSubmissionName,
  sameSubmissionName,
} from '../common/pending-submission-lock';
import {
  CommissionInterestResponseDTO,
  toCommissionInterestResponse,
} from './commission-interest-response';
import { CreateCommissionInterestDto } from './dto/create-commission-interest.dto';
import { CULTURE_ERROR_CODE } from './culture.constants';
import { CommissionInterest } from './entities/commission-interest.entity';

@Injectable()
export class CommissionInterestsService {
  constructor(
    @InjectRepository(CommissionInterest)
    private readonly commissionInterests: Repository<CommissionInterest>,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
  ) {}

  async create(
    memberId: string,
    dto: CreateCommissionInterestDto,
  ): Promise<CommissionInterestResponseDTO> {
    // ENG-727: one interest per member per commission. A commission is named
    // by its title and the person it is for; the row has no status, so any
    // earlier interest in the same commission refuses the next. The lock makes
    // the check and the insert one step.
    const saved = await this.commissionInterests.manager.transaction(
      async (manager) => {
        await lockPendingSubmission(
          manager,
          'commission_interest',
          memberId,
          `${normalisedSubmissionName(dto.commissionTitle)}|${normalisedSubmissionName(dto.recipientName)}`,
        );
        const interestsInTransaction =
          manager.getRepository(CommissionInterest);
        const hasRecordedInterest = await interestsInTransaction.exists({
          where: {
            memberId,
            commissionTitle: sameSubmissionName(
              dto.commissionTitle,
              'pendingCommissionTitle',
            ),
            recipientName: sameSubmissionName(
              dto.recipientName,
              'pendingCommissionRecipient',
            ),
          },
        });
        if (hasRecordedInterest) {
          throw new ConflictException(
            codedErrorBody(
              CULTURE_ERROR_CODE.COMMISSION_INTEREST_ALREADY_PENDING,
              'You already told us you are interested in this commission',
            ),
          );
        }
        return interestsInTransaction.save(
          interestsInTransaction.create({
            memberId,
            commissionTitle: dto.commissionTitle,
            commissionCategory: dto.commissionCategory,
            recipientName: dto.recipientName,
            message: dto.message?.trim() ? dto.message.trim() : null,
          }),
        );
      },
    );
    // Tell whoever works the commission-interest queue that an interest
    // landed. Awaited, but safe to await: `announce` catches everything
    // internally, so a notification failure can never fail the member's
    // submission.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.CommissionInterests,
      saved.id,
    );
    return toCommissionInterestResponse(saved);
  }
}
