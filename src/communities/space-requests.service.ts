import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { isUniqueViolation } from '../common/db-errors';
import { MemberLookup } from '../common/member-ref';
import { Profile } from '../users/entities/profile.entity';
import { bookClubNoSpacesError, isBookClub } from './community-kind';
import { CommunityMembershipService } from './community-membership.service';
import { toStoredPlainTextOrNull } from './community-plain-text';
import { communityRefusal } from './community-refusals';
import { CreateSpaceRequestDto } from './dto/create-space-request.dto';
import { Community } from './entities/community.entity';
import { RosterRole } from './entities/community-member.entity';
import {
  CommunitySpaceRequest,
  CommunitySpaceRequestStatus,
} from './entities/community-space-request.entity';
import {
  LatestSpaceRequestResponseDTO,
  SpaceRequestDTO,
  toSpaceRequestDTO,
} from './space-request-response';
import {
  SPACES_ALREADY_ALLOWED_CODE,
  SPACE_REQUEST_ALREADY_OPEN_CODE,
  SUBCOMMUNITIES_NOT_ALLOWED_CODE,
} from './subcommunity-rules';

/**
 * A community owner or co-owner asking platform staff to switch spaces on.
 * Staff (owner, co-owner, mod) can read the latest request; only the owner
 * and co-owners can file or withdraw one. Staff decide it from
 * `AdminCommunitySpaceRequestsService`.
 */
@Injectable()
export class SpaceRequestsService {
  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunitySpaceRequest)
    private readonly requests: Repository<CommunitySpaceRequest>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    private readonly membership: CommunityMembershipService,
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
  ) {}

  async latest(
    slug: string,
    actorId: string,
  ): Promise<LatestSpaceRequestResponseDTO> {
    const communityId = await this.membership.assertStaffForReadBySlug(
      slug,
      actorId,
    );
    const request = await this.requests.findOne({
      where: { communityId },
      order: { createdAt: 'DESC' },
    });
    return { request: request ? await this.toDto(request) : null };
  }

  async create(
    slug: string,
    actorId: string,
    dto: CreateSpaceRequestDto,
  ): Promise<SpaceRequestDTO> {
    const community = await this.loadForOwnerLevel(slug, actorId);
    if (community.parentId !== null) {
      throw new ConflictException({
        message: 'A space cannot host spaces of its own',
        code: SUBCOMMUNITIES_NOT_ALLOWED_CODE,
      });
    }
    // Names the real cause ahead of "already hosts spaces".
    if (isBookClub(community)) throw bookClubNoSpacesError();
    if (community.allowsSubcommunities) {
      throw new ConflictException({
        message: 'This community already hosts spaces',
        code: SPACES_ALREADY_ALLOWED_CODE,
      });
    }
    if (community.frozenAt) {
      throw communityRefusal('COMMUNITY_UNDER_REVIEW_FROZEN');
    }
    const alreadyOpen = await this.openRequestFor(community.id);
    if (alreadyOpen) throw SpaceRequestsService.alreadyOpen();

    let saved: CommunitySpaceRequest;
    try {
      saved = await this.requests.save(
        this.requests.create({
          communityId: community.id,
          requestedByUserId: actorId,
          note: toStoredPlainTextOrNull(dto.note),
          status: CommunitySpaceRequestStatus.Open,
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw SpaceRequestsService.alreadyOpen();
      throw error;
    }
    // Safe to await: `announce` catches everything internally.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.CommunitySpaceRequests,
      saved.id,
    );
    return this.toDto(saved);
  }

  async withdraw(slug: string, actorId: string): Promise<SpaceRequestDTO> {
    const community = await this.loadForOwnerLevel(slug, actorId);
    const open = await this.openRequestFor(community.id);
    if (!open) throw communityRefusal('COMMUNITY_SPACE_REQUEST_NOT_FOUND');
    const decidedAt = new Date();
    // Conditional on status still being `open`: a concurrent approval or
    // decline may have already closed this row between the read above and
    // this write, and the last writer must not overwrite a terminal status.
    const result = await this.requests.update(
      { id: open.id, status: CommunitySpaceRequestStatus.Open },
      {
        status: CommunitySpaceRequestStatus.Withdrawn,
        decidedAt,
        decidedByUserId: actorId,
      },
    );
    if (!result.affected) {
      throw communityRefusal('COMMUNITY_SPACE_REQUEST_NOT_FOUND');
    }
    return this.toDto({
      ...open,
      status: CommunitySpaceRequestStatus.Withdrawn,
      decidedAt,
      decidedByUserId: actorId,
    });
  }

  /**
   * Staff write gate (`assertOwnerOrModBySlug`): 404 for a private community
   * the caller is outside of and for a non-staff caller of a taken-down
   * community, 403 `COMMUNITY_TAKEN_DOWN` for its staff, 409
   * `COMMUNITY_ARCHIVED` for staff of an archived community, and 403 for a
   * plain member. Then 403 for a mod: filing and withdrawing are owner-level
   * decisions.
   */
  private async loadForOwnerLevel(
    slug: string,
    actorId: string,
  ): Promise<Community> {
    const communityId = await this.membership.assertOwnerOrModBySlug(
      slug,
      actorId,
    );
    const community = await this.communities.findOne({
      where: { id: communityId },
    });
    if (!community) throw communityRefusal('COMMUNITY_NOT_FOUND');
    const role = await this.membership.effectiveRole(community, actorId);
    if (role !== RosterRole.Owner && role !== RosterRole.CoOwner) {
      throw communityRefusal('COMMUNITY_SPACE_REQUEST_OWNER_LEVEL_ONLY');
    }
    return community;
  }

  private openRequestFor(
    communityId: string,
  ): Promise<CommunitySpaceRequest | null> {
    return this.requests.findOne({
      where: { communityId, status: CommunitySpaceRequestStatus.Open },
    });
  }

  private async toDto(
    request: CommunitySpaceRequest,
  ): Promise<SpaceRequestDTO> {
    const requesters = await new MemberLookup(this.profiles).byUserIds([
      request.requestedByUserId,
    ]);
    return toSpaceRequestDTO(
      request,
      requesters.get(request.requestedByUserId) ?? null,
    );
  }

  private static alreadyOpen(): ConflictException {
    return new ConflictException({
      message: 'This community already has an open space request',
      code: SPACE_REQUEST_ALREADY_OPEN_CODE,
    });
  }
}
