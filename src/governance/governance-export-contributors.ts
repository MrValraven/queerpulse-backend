import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { ChangemakerNomination } from '../changemakers/entities/changemaker-nomination.entity';
import { IntakeSubmission } from '../intakes/entities/intake-submission.entity';
import { RoadmapIdea } from '../roadmap/entities/roadmap-idea.entity';
import { RoadmapItemComment } from '../roadmap/entities/roadmap-item-comment.entity';
import { RoadmapVote } from '../roadmap/entities/roadmap-vote.entity';
import { GovernanceProposalCosignature } from './entities/governance-proposal-cosignature.entity';
import { GovernanceProposal } from './entities/governance-proposal.entity';
import { GovernanceVote } from './entities/governance-vote.entity';

/**
 * `governance`: how the member took part in running the place.
 *
 * Their VOTES, each carrying the proposal's title and window so the record
 * reads on its own, plus the proposals they PUT FORWARD (a proposal's title and
 * description are the member's own writing, and until now they had no way to
 * take them). Nothing about how anyone ELSE voted: a ballot belongs to the
 * person who cast it.
 */
@ExportContributor({ covers: [GovernanceVote, GovernanceProposal] })
export class GovernanceExportContributor implements DataExportContribution {
  readonly category = 'governance';
  readonly archiveKey = 'governance';

  constructor(
    @InjectRepository(GovernanceVote)
    private readonly governanceVotes: Repository<GovernanceVote>,
    @InjectRepository(GovernanceProposal)
    private readonly governanceProposals: Repository<GovernanceProposal>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [votes, authored] = await Promise.all([
      this.governanceVotes.find({
        where: { memberId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.governanceProposals.find({
        where: { proposedByMemberId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    const proposalIds = votes.map((vote) => vote.proposalId);
    const votedProposals = proposalIds.length
      ? await this.governanceProposals.find({ where: { id: In(proposalIds) } })
      : [];
    const proposalById = new Map(
      votedProposals.map((proposal) => [proposal.id, proposal]),
    );
    return [
      ...votes.map((vote) => {
        const proposal = proposalById.get(vote.proposalId);
        return {
          type: 'vote' as const,
          id: vote.id,
          proposalId: vote.proposalId,
          proposalTitle: proposal?.title ?? null,
          proposalType: proposal?.type ?? null,
          proposalStatus: proposal?.status ?? null,
          choice: vote.choice,
          votedAt: vote.createdAt.toISOString(),
        };
      }),
      ...authored.map((proposal) => ({
        type: 'proposal' as const,
        id: proposal.id,
        proposalType: proposal.type,
        title: proposal.title,
        description: proposal.description,
        status: proposal.status,
        opensAt: proposal.opensAt.toISOString(),
        closesAt: proposal.closesAt.toISOString(),
        createdAt: proposal.createdAt.toISOString(),
      })),
    ];
  }
}

/**
 * `governance` -> `governanceActivity`: the member's other ways of shaping
 * the platform. The proposals they co-signed, the roadmap ideas they
 * submitted, their roadmap comments and votes, the changemakers they
 * nominated, and the forms they sent the team (grants, incubator,
 * governance concerns, culture submissions).
 *
 * A nomination names a nominee who is a member by id. For somebody off the
 * platform it keeps the name the member typed; the nominee's contact details
 * are that person's data and stay out.
 */
@ExportContributor({
  covers: [
    GovernanceProposalCosignature,
    RoadmapIdea,
    RoadmapItemComment,
    RoadmapVote,
    ChangemakerNomination,
    IntakeSubmission,
  ],
})
export class GovernanceActivityExportContributor implements DataExportContribution {
  readonly category = 'governance';
  readonly archiveKey = 'governanceActivity';

  constructor(
    @InjectRepository(GovernanceProposalCosignature)
    private readonly cosignatures: Repository<GovernanceProposalCosignature>,
    @InjectRepository(RoadmapIdea)
    private readonly roadmapIdeas: Repository<RoadmapIdea>,
    @InjectRepository(RoadmapItemComment)
    private readonly roadmapComments: Repository<RoadmapItemComment>,
    @InjectRepository(RoadmapVote)
    private readonly roadmapVotes: Repository<RoadmapVote>,
    @InjectRepository(ChangemakerNomination)
    private readonly nominations: Repository<ChangemakerNomination>,
    @InjectRepository(IntakeSubmission)
    private readonly intakeSubmissions: Repository<IntakeSubmission>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [cosignatures, ideas, comments, votes, nominations, submissions] =
      await Promise.all([
        this.cosignatures.find({ where: { memberId: userId }, ...byCreatedAt }),
        this.roadmapIdeas.find({
          where: { submittedById: userId },
          ...byCreatedAt,
        }),
        this.roadmapComments.find({
          where: { authorId: userId },
          ...byCreatedAt,
        }),
        this.roadmapVotes.find({ where: { memberId: userId }, ...byCreatedAt }),
        this.nominations.find({
          where: { nominatorId: userId },
          ...byCreatedAt,
        }),
        this.intakeSubmissions.find({
          where: { submitterId: userId },
          ...byCreatedAt,
        }),
      ]);
    return [
      ...cosignatures.map((cosignature) => ({
        type: 'cosignature' as const,
        id: cosignature.id,
        proposalId: cosignature.proposalId,
        createdAt: cosignature.createdAt.toISOString(),
      })),
      ...ideas.map((idea) => ({
        type: 'roadmapIdea' as const,
        id: idea.id,
        text: idea.text,
        ideaCategory: idea.category,
        status: idea.status,
        createdAt: idea.createdAt.toISOString(),
      })),
      ...comments.map((comment) => ({
        type: 'roadmapComment' as const,
        id: comment.id,
        itemId: comment.itemId,
        body: comment.body,
        hidden: comment.hidden,
        createdAt: comment.createdAt.toISOString(),
      })),
      ...votes.map((vote) => ({
        type: 'roadmapVote' as const,
        id: vote.id,
        targetType: vote.targetType,
        targetId: vote.targetId,
        createdAt: vote.createdAt.toISOString(),
      })),
      ...nominations.map((nomination) => ({
        type: 'changemakerNomination' as const,
        id: nomination.id,
        nomineeUserId: nomination.nomineeUserId,
        nomineeName: nomination.nomineeUserId ? null : nomination.nomineeName,
        reason: nomination.reason,
        status: nomination.status,
        createdAt: nomination.createdAt.toISOString(),
        reviewedAt: isoOrNull(nomination.reviewedAt),
      })),
      ...submissions.map((submission) => ({
        type: 'formSubmission' as const,
        id: submission.id,
        kind: submission.kind,
        payload: submission.payload,
        status: submission.status,
        createdAt: submission.createdAt.toISOString(),
      })),
    ];
  }
}
