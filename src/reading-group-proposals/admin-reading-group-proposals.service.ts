import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { codedErrorBody } from '../common/coded-error';
import { MemberLookup } from '../common/member-ref';
import { slugify } from '../common/slug.util';
import {
  AccessTier,
  CommunityKind,
  CommunityType,
} from '../communities/entities/community.entity';
import {
  CommunitiesService,
  CreateCommunityInput,
} from '../communities/communities.service';
import { CommunityKindLookupService } from '../communities/community-kind-lookup.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import {
  ReadingGroupProposal,
  ReadingGroupProposalFormat,
  ReadingGroupProposalStatus,
} from './entities/reading-group-proposal.entity';
import {
  AdminReadingGroupProposalDTO,
  AdminReadingGroupProposalsPageDTO,
  toAdminReadingGroupProposalDTO,
} from './admin-reading-group-proposals-response';
import { ListAdminReadingGroupProposalsQuery } from './dto/list-admin-reading-group-proposals.query';
import { READING_GROUP_PROPOSAL_ERROR_CODE } from './reading-group-proposals.constants';

/** One page of the admin reading-group-proposal list. */
export const ADMIN_READING_GROUP_PROPOSALS_PAGE_SIZE = 20;

/**
 * The community a newly approved reading group is created with. A reading
 * group is a small standing group that reads together, starting with one
 * book, so the shape is fixed here
 * rather than asked of the reviewing admin: the member already told us the
 * book, why, the meeting format and the size cap, and re-asking a moderator to
 * retype all four into a community form is exactly the friction that left this
 * queue unwired.
 *
 * `Request` access, not `Public`: the proposal carries a hard size cap
 * (`maxPeople` is 4, 6 or 8), so the owner has to be able to hold the group at
 * the size they asked for. `isPubliclyListed` stays off — a signed-out teaser
 * is the owner's call to make later, never the platform's on their behalf.
 */
const READING_GROUP_COMMUNITY_TYPE = CommunityType.Arts;
const READING_GROUP_ACCESS_TIER = AccessTier.Request;
const READING_GROUP_FEATURES = ['discussion', 'events', 'roster'];
/** Lisbon is the only city. */
const READING_GROUP_CITY = 'Lisbon';

/**
 * Read model behind the admin dashboard's reading-group-proposal oversight
 * surface: every "Start your own group" a member has submitted, newest first,
 * optionally filtered by format and by decision state, paginated.
 *
 * Every row is hand-mapped to `AdminReadingGroupProposalDTO` (never a raw
 * entity), and the proposing members are resolved in ONE batched profile lookup
 * across the whole page — never one query per row — mirroring
 * `AdminInvitesService`.
 *
 * The three decisions are NOT symmetric (LOC-19):
 *  - `approve` CREATES a real community owned by the proposer and tells them
 *    where it is. Before this it stamped four columns and saved, so approving
 *    a proposal changed a varchar and nothing else ever happened.
 *  - `decline` requires a reason and tells the proposer that reason.
 *  - `archive` is the only silent one: it is "filed away without a verdict",
 *    so there is no outcome to notify a member about.
 */
@Injectable()
export class AdminReadingGroupProposalsService {
  private readonly logger = new Logger(AdminReadingGroupProposalsService.name);

  constructor(
    @InjectRepository(ReadingGroupProposal)
    private readonly proposals: Repository<ReadingGroupProposal>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    // The real community create path, reused rather than reimplemented: slug
    // allocation, the `communities_ref_seq` ref, the owner's roster row, the
    // `COMMUNITY_MEMBER_JOINED` emit and the create transaction's retry loop
    // all live there and must not be duplicated here.
    private readonly communities: CommunitiesService,
    private readonly notifications: NotificationsService,
    // Resolves the kind of each created community in one batched read, so the
    // console links a book club under its own path.
    private readonly communityKinds: CommunityKindLookupService,
  ) {}

  async list(
    query: ListAdminReadingGroupProposalsQuery,
  ): Promise<AdminReadingGroupProposalsPageDTO> {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = ADMIN_READING_GROUP_PROPOSALS_PAGE_SIZE;

    const proposalQueryBuilder = this.proposals
      .createQueryBuilder('proposal')
      .orderBy('proposal.createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    if (query.format) {
      proposalQueryBuilder.andWhere('proposal.format = :format', {
        format: query.format,
      });
    }

    if (query.status) {
      proposalQueryBuilder.andWhere('proposal.status = :status', {
        status: query.status,
      });
    }

    const [rows, total] = await proposalQueryBuilder.getManyAndCount();
    if (!rows.length) {
      return { items: [], total, page, pageSize };
    }

    const memberLookup = new MemberLookup(this.profiles);
    const memberIds = [...new Set(rows.map((row) => row.memberId))];
    const refsByUserId = await memberLookup.byUserIds(memberIds, {
      inactive: 'include',
    });

    const createdCommunitySlugs = rows.flatMap((row) =>
      row.createdCommunitySlug ? [row.createdCommunitySlug] : [],
    );
    const kindsBySlug = await this.communityKinds.kindsForSlugs(
      createdCommunitySlugs,
    );

    const items: AdminReadingGroupProposalDTO[] = rows.map((proposal) =>
      toAdminReadingGroupProposalDTO(
        proposal,
        refsByUserId.get(proposal.memberId) ?? null,
        proposal.createdCommunitySlug
          ? (kindsBySlug.get(proposal.createdCommunitySlug) ?? null)
          : null,
      ),
    );

    return { items, total, page, pageSize };
  }

  /**
   * Approve a proposal: create the member's reading group as a real community
   * they own, record the decision, and tell them where it is.
   *
   * ONE decision per proposal (ENG-711). The proposal row is read under a
   * `pessimistic_write` lock inside a transaction, and only a row that is
   * still `pending` with no `createdCommunitySlug` may be approved. Anything
   * else (declined, archived, already approved) answers 409
   * `READING_GROUP_PROPOSAL_ALREADY_DECIDED`. A second approve or a decline
   * racing this one waits on the row lock, then sees the decided row and
   * gets the same 409, so a double click or two moderators on the same queue
   * can never mint two communities or overturn a decline.
   *
   * Ordering inside the lock is deliberate: the community is created FIRST
   * and the proposal is only stamped once that has succeeded. A failed create
   * rolls the transaction back and leaves the proposal `pending` and
   * re-approvable. The proposer is told only after the decision commits.
   */
  async approve(
    id: string,
    adminUserId: string,
    note?: string,
  ): Promise<AdminReadingGroupProposalDTO> {
    const { saved, community } = await this.proposals.manager.transaction(
      async (manager) => {
        const proposalRepository = manager.getRepository(ReadingGroupProposal);
        const proposal = await proposalRepository.findOne({
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!proposal) {
          throw new NotFoundException('Reading-group proposal not found.');
        }
        if (
          proposal.status !== ReadingGroupProposalStatus.Pending ||
          proposal.createdCommunitySlug
        ) {
          throw AdminReadingGroupProposalsService.alreadyDecidedError();
        }

        const createdCommunity = await this.communities.create(
          proposal.memberId,
          this.communityInputFor(proposal),
        );

        proposal.status = ReadingGroupProposalStatus.Approved;
        proposal.decidedAt = new Date();
        proposal.decidedBy = adminUserId;
        proposal.decisionNote =
          AdminReadingGroupProposalsService.trimToNull(note);
        proposal.createdCommunitySlug = createdCommunity.slug;
        const savedProposal = await proposalRepository.save(proposal);
        return { saved: savedProposal, community: createdCommunity };
      },
    );

    await this.notifyDecided(saved, {
      decision: 'approved',
      communitySlug: community.slug,
      communityName: community.name,
    });

    return this.toDTO(saved);
  }

  /**
   * Decline a proposal with a REQUIRED reason, and tell the proposer that
   * reason. The reason is stored in the same `decisionNote` column the other
   * two decisions use — one audit field, not a second parallel one.
   */
  async decline(
    id: string,
    adminUserId: string,
    reason: string,
  ): Promise<AdminReadingGroupProposalDTO> {
    const trimmedReason = AdminReadingGroupProposalsService.trimToNull(reason);
    if (!trimmedReason) {
      throw new BadRequestException(
        'A declined reading-group proposal needs a reason.',
      );
    }

    const updateResult = await this.proposals.update(
      {
        id,
        status: ReadingGroupProposalStatus.Pending,
        createdCommunitySlug: IsNull(),
      },
      {
        status: ReadingGroupProposalStatus.Declined,
        decidedAt: new Date(),
        decidedBy: adminUserId,
        decisionNote: trimmedReason,
      },
    );

    if (!updateResult.affected) {
      await this.loadOr404(id);
      throw AdminReadingGroupProposalsService.alreadyDecidedError();
    }

    const saved = await this.loadOr404(id);

    await this.notifyDecided(saved, {
      decision: 'declined',
      reason: trimmedReason,
    });

    return this.toDTO(saved);
  }

  /**
   * Archive a proposal: filed away without an accept/reject verdict, and the
   * ONE decision that stays silent. There is no outcome to report, and telling
   * a member "your proposal was archived" would be a notification whose only
   * content is that nobody decided.
   */
  async archive(
    id: string,
    adminUserId: string,
    note?: string,
  ): Promise<AdminReadingGroupProposalDTO> {
    const updateResult = await this.proposals.update(
      {
        id,
        status: In([
          ReadingGroupProposalStatus.Pending,
          ReadingGroupProposalStatus.Declined,
        ]),
        createdCommunitySlug: IsNull(),
      },
      {
        status: ReadingGroupProposalStatus.Archived,
        decidedAt: new Date(),
        decidedBy: adminUserId,
        decisionNote: AdminReadingGroupProposalsService.trimToNull(note),
      },
    );

    if (!updateResult.affected) {
      await this.loadOr404(id);
      throw AdminReadingGroupProposalsService.alreadyDecidedError();
    }

    const saved = await this.loadOr404(id);
    return this.toDTO(saved);
  }

  // --- internals ------------------------------------------------------------

  private async loadOr404(id: string): Promise<ReadingGroupProposal> {
    const proposal = await this.proposals.findOne({ where: { id } });
    if (!proposal) {
      throw new NotFoundException('Reading-group proposal not found.');
    }
    return proposal;
  }

  /** Hand-map to the DTO with the proposer resolved. Never a raw entity. */
  private async toDTO(
    proposal: ReadingGroupProposal,
  ): Promise<AdminReadingGroupProposalDTO> {
    const memberLookup = new MemberLookup(this.profiles);
    const refsByUserId = await memberLookup.byUserIds([proposal.memberId], {
      inactive: 'include',
    });
    const createdCommunityKind = proposal.createdCommunitySlug
      ? await this.communityKinds.kindForSlug(proposal.createdCommunitySlug)
      : null;
    return toAdminReadingGroupProposalDTO(
      proposal,
      refsByUserId.get(proposal.memberId) ?? null,
      createdCommunityKind,
    );
  }

  /**
   * The proposal, translated into the community that IS the reading group. The
   * member's own words carry across verbatim wherever they fit: the club name
   * becomes the community name and the desired handle (the first book's title
   * stands in when the club name was left blank), the book becomes what the
   * club is reading now, "why this book?" becomes the purpose, and the format
   * and size cap become the tags, the online flag and the who-it-is-for line.
   * The tagline and who-it-is-for line say the group STARTS with this book, so
   * they stay true after the owner moves the club on to its next read.
   */
  private communityInputFor(
    proposal: ReadingGroupProposal,
  ): CreateCommunityInput {
    const book = proposal.book.trim();
    const clubName = proposal.clubName?.trim() || null;
    const communityName = clubName ?? book;
    const why = proposal.why?.trim() ?? '';
    const startingWithSentence = `A reading group, starting with ${book}.`;
    // The tagline column caps at 200; the purpose keeps the whole sentence so a
    // long title never ends the purpose mid-word.
    const tagline = startingWithSentence.slice(0, 200);
    // A club name with no Latin letters or digits (emoji, Cyrillic, bare
    // punctuation) slugifies to nothing, so the book seeds the handle.
    const hasSluggableClubName = slugify(communityName, '') !== '';
    const handle = hasSluggableClubName ? communityName : book;
    const isOnline = proposal.format !== ReadingGroupProposalFormat.InPerson;
    const meetsInPerson = proposal.format !== ReadingGroupProposalFormat.Online;

    // The club's kind is `book_club`, so no `book-club` tag is added; the tags
    // start empty and gain the format tags only.
    const tags: string[] = [];
    if (meetsInPerson) tags.push('in-person-meetups');
    if (isOnline) tags.push('virtual-online');

    return {
      kind: CommunityKind.BookClub,
      // `clubName` and `book` are both capped at 200 by the create DTO and the
      // columns, the same cap `CreateCommunityDto.name` carries, so either
      // transfers whole.
      name: communityName,
      handle,
      nowReading: book,
      tagline,
      purpose: why || startingWithSentence,
      whoFor: `Members who want to read together, starting with ${book}, in a group of up to ${proposal.maxPeople}.`,
      type: READING_GROUP_COMMUNITY_TYPE,
      accessTier: READING_GROUP_ACCESS_TIER,
      rosterVisible: true,
      features: READING_GROUP_FEATURES,
      // No house rules are invented on the owner's behalf: the group's rules
      // are theirs to write, and a rule nobody agreed to is worse than none.
      rules: [],
      tags,
      isOnline,
      city: meetsInPerson ? READING_GROUP_CITY : null,
      isPubliclyListed: false,
    };
  }

  /**
   * Best-effort "here is what happened to your proposal" to the proposer,
   * in-app plus push (never email — QueerPulse sends none). Never throws: the
   * decision has already committed by the time this runs, and a notification
   * failure must not turn a completed approval into a 500 the admin retries.
   */
  private async notifyDecided(
    proposal: ReadingGroupProposal,
    outcome: {
      decision: 'approved' | 'declined';
      communitySlug?: string;
      communityName?: string;
      reason?: string;
    },
  ): Promise<void> {
    try {
      await this.notifications.create(
        proposal.memberId,
        NotificationType.ReadingGroupProposalDecided,
        {
          // `source` + `communitySlug` are the structural deep-link pair the
          // client's `sourceHrefFromPayload` already understands, so an
          // approval lands the proposer on their new community with no new
          // routing code.
          source: 'community',
          decision: outcome.decision,
          book: proposal.book,
          ...(outcome.communitySlug
            ? { communitySlug: outcome.communitySlug }
            : {}),
          ...(outcome.communityName
            ? { communityName: outcome.communityName }
            : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        },
      );
    } catch (error) {
      this.logger.warn(
        `Failed to notify proposer of reading-group proposal ${proposal.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** The one 409 every decision answers once the proposal is decided. */
  private static alreadyDecidedError(): ConflictException {
    return new ConflictException(
      codedErrorBody(
        READING_GROUP_PROPOSAL_ERROR_CODE.ALREADY_DECIDED,
        'This proposal has already been decided.',
      ),
    );
  }

  /** Empty or whitespace-only free text stores as NULL, never as a blank. */
  private static trimToNull(value: string | undefined | null): string | null {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }
}
