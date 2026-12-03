import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { CommissionInterest } from '../culture/entities/commission-interest.entity';
import { VolunteerOpportunityTeam } from './entities/volunteer-opportunity-team.entity';
import { VolunteerOpportunity } from './entities/volunteer-opportunity.entity';
import { VolunteerSignup } from './entities/volunteer-signup.entity';

/**
 * `volunteering`: the member's signups and what became of them.
 *
 * Each row carries the opportunity's org/role/causes alongside the signup, for
 * the same reason the `events` category inlines an event's title: an archive of
 * opaque uuids is not something a person can read. One extra query fetches all
 * the opportunities at once, guarded for the never-signed-up case.
 */
@ExportContributor({ covers: [VolunteerSignup] })
export class VolunteeringExportContributor implements DataExportContribution {
  readonly category = 'volunteering';
  readonly archiveKey = 'volunteering';

  constructor(
    @InjectRepository(VolunteerSignup)
    private readonly volunteerSignups: Repository<VolunteerSignup>,
    @InjectRepository(VolunteerOpportunity)
    private readonly volunteerOpportunities: Repository<VolunteerOpportunity>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const signups = await this.volunteerSignups.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    const opportunityIds = signups.map((signup) => signup.opportunityId);
    const opportunities = opportunityIds.length
      ? await this.volunteerOpportunities.find({
          where: { id: In(opportunityIds) },
        })
      : [];
    const opportunityById = new Map(
      opportunities.map((opportunity) => [opportunity.id, opportunity]),
    );
    return signups.map((signup) => {
      const opportunity = opportunityById.get(signup.opportunityId);
      return {
        id: signup.id,
        opportunityId: signup.opportunityId,
        org: opportunity?.org ?? null,
        role: opportunity?.role ?? null,
        causes: opportunity?.causes ?? null,
        location: opportunity?.location ?? null,
        note: signup.note,
        status: signup.status,
        signedUpAt: signup.createdAt.toISOString(),
        decidedAt: signup.decidedAt ? signup.decidedAt.toISOString() : null,
      };
    });
  }
}

/**
 * `volunteering` -> `volunteeringRoles`: the volunteer roles the member
 * posted, the opportunity teams they sit on, and the Commission Board
 * projects they expressed interest in (with their message).
 */
@ExportContributor({
  covers: [VolunteerOpportunity, VolunteerOpportunityTeam, CommissionInterest],
})
export class VolunteeringRolesExportContributor implements DataExportContribution {
  readonly category = 'volunteering';
  readonly archiveKey = 'volunteeringRoles';

  constructor(
    @InjectRepository(VolunteerOpportunity)
    private readonly opportunities: Repository<VolunteerOpportunity>,
    @InjectRepository(VolunteerOpportunityTeam)
    private readonly opportunityTeams: Repository<VolunteerOpportunityTeam>,
    @InjectRepository(CommissionInterest)
    private readonly commissionInterests: Repository<CommissionInterest>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [posted, teams, interests] = await Promise.all([
      this.opportunities.find({ where: { posterId: userId }, ...byCreatedAt }),
      this.opportunityTeams.find({ where: { userId }, ...byCreatedAt }),
      this.commissionInterests.find({
        where: { memberId: userId },
        ...byCreatedAt,
      }),
    ]);
    return [
      ...posted.map((opportunity) => ({
        type: 'posted' as const,
        id: opportunity.id,
        slug: opportunity.slug,
        org: opportunity.org,
        role: opportunity.role,
        status: opportunity.status,
        createdAt: opportunity.createdAt.toISOString(),
      })),
      ...teams.map((team) => ({
        type: 'team' as const,
        id: team.id,
        opportunityId: team.opportunityId,
        createdAt: team.createdAt.toISOString(),
      })),
      ...interests.map((interest) => ({
        type: 'commissionInterest' as const,
        id: interest.id,
        commissionTitle: interest.commissionTitle,
        commissionCategory: interest.commissionCategory,
        recipientName: interest.recipientName,
        message: interest.message,
        createdAt: interest.createdAt.toISOString(),
      })),
    ];
  }
}
