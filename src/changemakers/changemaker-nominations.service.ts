import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, IsNull, Repository } from 'typeorm';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { codedErrorBody } from '../common/coded-error';
import { MemberLookup } from '../common/member-ref';
import {
  lockPendingSubmission,
  normalisedSubmissionName,
  sameSubmissionName,
} from '../common/pending-submission-lock';
import { Profile } from '../users/entities/profile.entity';
import { CreateChangemakerNominationDto } from './dto/create-changemaker-nomination.dto';
import {
  ChangemakerNomination,
  ChangemakerNominationStatus,
} from './entities/changemaker-nomination.entity';
import { CHANGEMAKER_ERROR_CODE } from './changemakers.constants';
import {
  ChangemakerNominationResponseDTO,
  toChangemakerNominationResponse,
} from './changemaker-nomination-response';

@Injectable()
export class ChangemakerNominationsService {
  constructor(
    @InjectRepository(ChangemakerNomination)
    private readonly changemakerNominations: Repository<ChangemakerNomination>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
  ) {}

  async create(
    nominatorId: string,
    dto: CreateChangemakerNominationDto,
  ): Promise<ChangemakerNominationResponseDTO> {
    const nomineeUserId = await this.resolveNominee(nominatorId, dto);
    const nomineeName = dto.nomineeName.trim();
    // ENG-720: one pending nomination per nominator per nominee. A picked
    // member is the nominee by id; a typed name with no pick is the nominee by
    // its normalised name. The lock makes the check and the insert one step.
    const nomineeKey = nomineeUserId
      ? `member:${nomineeUserId}`
      : `name:${normalisedSubmissionName(nomineeName)}`;
    const sameNomineeWhere: FindOptionsWhere<ChangemakerNomination> =
      nomineeUserId
        ? { nomineeUserId }
        : {
            nomineeUserId: IsNull(),
            nomineeName: sameSubmissionName(nomineeName),
          };
    const saved = await this.changemakerNominations.manager.transaction(
      async (manager) => {
        await lockPendingSubmission(
          manager,
          'changemaker_nomination',
          nominatorId,
          nomineeKey,
        );
        const nominationsInTransaction = manager.getRepository(
          ChangemakerNomination,
        );
        const hasPendingNomination = await nominationsInTransaction.exists({
          where: {
            nominatorId,
            status: ChangemakerNominationStatus.Pending,
            ...sameNomineeWhere,
          },
        });
        if (hasPendingNomination) {
          throw new ConflictException(
            codedErrorBody(
              CHANGEMAKER_ERROR_CODE.CHANGEMAKER_NOMINATION_ALREADY_PENDING,
              'You already nominated this person and the nomination is waiting for review',
            ),
          );
        }
        return nominationsInTransaction.save(
          nominationsInTransaction.create({
            nominatorId,
            nomineeName,
            reason: dto.reason.trim(),
            nomineeUserId,
            nomineeContact: dto.nomineeContact?.trim() || null,
          }),
        );
      },
    );
    // Tell whoever works the changemaker-nomination queue that a nomination
    // landed. Awaited, but safe to await: `announce` catches everything
    // internally, so a notification failure can never fail the member's
    // submission.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.ChangemakerNominations,
      saved.id,
    );
    return toChangemakerNominationResponse(saved);
  }

  /**
   * COM-18: turns the form's optional member pick into a stored `userId`.
   *
   * An unresolvable slug is a 400 rather than a silently dropped null. The
   * picker only ever submits a slug it got back from `GET /search?type=member`
   * a moment earlier, so failing here means the nominator's pick no longer
   * points at an active member — and quietly saving the nomination without it
   * would tell them their pick was recorded when it was not.
   *
   * Nominating yourself is also a 400. Change Makers is a curated directory a
   * moderator opens a story from, and the whole surface is built around a
   * member putting SOMEONE ELSE forward (the copy, the queue's
   * "Nominated by {name}" line, the note promising the nominee is not told).
   * A self-nomination is a different request — "cover me" — and it should not
   * arrive disguised as community recognition.
   */
  private async resolveNominee(
    nominatorId: string,
    dto: CreateChangemakerNominationDto,
  ): Promise<string | null> {
    const slug = dto.nomineeSlug?.trim();
    if (!slug) return null;

    // Restricted to profiles of active users by `MemberLookup` itself.
    const nomineeUserId = await new MemberLookup(this.profiles).userIdForSlug(
      slug,
    );
    if (!nomineeUserId) {
      throw new BadRequestException('That member could not be found');
    }
    if (nomineeUserId === nominatorId) {
      throw new BadRequestException('You cannot nominate yourself');
    }
    return nomineeUserId;
  }
}
