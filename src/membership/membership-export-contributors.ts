import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { Invite } from './entities/invite.entity';
import { PlatformJoinRequest } from './entities/join-request.entity';

/**
 * `profile` -> `joinApplication`: the application the member sent before they
 * had an account, found through the invite its approval minted and the member
 * redeemed. Their name, email, city and message, where they heard about the
 * platform, the social profile they shared, the Terms revision and age
 * attestation they gave, and how it was decided. The mutual member's email is
 * another person's data, and the status token hash, the reviewer, and the
 * decline and approval keys stay out. Null when the member joined without an
 * application.
 */
@ExportContributor({ covers: [PlatformJoinRequest] })
export class JoinApplicationExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'joinApplication';

  constructor(
    @InjectRepository(PlatformJoinRequest)
    private readonly joinRequests: Repository<PlatformJoinRequest>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const application = await this.joinRequests
      .createQueryBuilder('joinRequest')
      .innerJoin(Invite, 'invite', 'joinRequest.inviteId = invite.id')
      .where('invite.acceptedBy = :userId', { userId })
      .orderBy('joinRequest.createdAt', 'DESC')
      .getOne();
    if (!application) return null;
    return {
      id: application.id,
      name: application.name,
      email: application.email,
      city: application.city,
      message: application.message,
      heardFrom: application.heardFrom,
      socialProfile: application.socialProfile,
      termsVersion: application.termsVersion,
      ageAttestedAt: application.ageAttestedAt.toISOString(),
      status: application.status,
      createdAt: application.createdAt.toISOString(),
      reviewedAt: isoOrNull(application.reviewedAt),
    };
  }
}

/**
 * `connections` -> `invitesSent`: the platform invites the member sent, with
 * their note, vouch and private note (the member's own label for who each
 * invite was for). The invite code is a credential and the invitee's
 * email is the invitee's own data, so both stay out; a used invite names the
 * member who joined by id.
 */
@ExportContributor({ covers: [Invite] })
export class InvitesSentExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'invitesSent';

  constructor(
    @InjectRepository(Invite)
    private readonly invites: Repository<Invite>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.invites.find({
      where: { inviterId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((invite) => ({
      id: invite.id,
      note: invite.note,
      vouch: invite.vouch,
      privateNote: invite.privateNote,
      personal: invite.personal,
      status: invite.status,
      acceptedByUserId: invite.acceptedBy,
      usedAt: isoOrNull(invite.usedAt),
      expiresAt: isoOrNull(invite.expiresAt),
      createdAt: invite.createdAt.toISOString(),
    }));
  }
}
