import { Type } from '@nestjs/common';
import { Repository } from 'typeorm';
import { BarterExportContributor } from '../barter/barter-export-contributors';
import { WatchHistoryExportContributor } from '../cinema/cinema-export-contributors';
import { CollectionsExportContributor } from '../collections/collections-export-contributors';
import {
  CommunityActivityExportContributor,
  CommunityMembershipsExportContributor,
  CommunityRequestsExportContributor,
} from '../communities/communities-export-contributors';
import { WorkExportContributor } from '../companies/companies-export-contributors';
import { ConnectionNotesExportContributor } from '../connections/connections-export-contributors';
import { DraftsExportContributor } from '../drafts/drafts-export-contributors';
import {
  EventParticipationExportContributor,
  EventPreferencesExportContributor,
  HiddenEventCommunitiesExportContributor,
} from '../events/events-export-contributors';
import { FeedPreferencesExportContributor } from '../feed/feed-export-contributors';
import { ForumActivityExportContributor } from '../forum/forum-export-contributors';
import { GovernanceActivityExportContributor } from '../governance/governance-export-contributors';
import { HandlesExportContributor } from '../handles/handles-export-contributors';
import { GroupListingsExportContributor } from '../housing-groups/housing-groups-export-contributors';
import {
  LandlordRecommendationsExportContributor,
  LandlordsExportContributor,
} from '../landlords/landlords-export-contributors';
import { ListingActivityExportContributor } from '../listings/listings-export-contributors';
import {
  MagazineArticleVersionsExportContributor,
  MagazineContributionsExportContributor,
  MagazinePaymentsExportContributor,
} from '../magazine/magazine-export-contributors';
import { SuggestionDismissalsExportContributor } from '../member-suggestions/member-suggestions-export-contributors';
import { CardScansExportContributor } from '../membership-cards/membership-cards-export-contributors';
import {
  InvitesSentExportContributor,
  JoinApplicationExportContributor,
} from '../membership/membership-export-contributors';
import {
  MessageActivityExportContributor,
  PinnedMessagesExportContributor,
} from '../messaging/messaging-export-contributors';
import { AppealsExportContributor } from '../moderation/moderation-export-contributors';
import { MemberPreferencesExportContributor } from '../preferences/preferences-export-contributors';
import {
  BoardExportContributor,
  ProfileSectionsExportContributor,
} from '../profiles/profiles-export-contributors';
import { RecognitionExportContributor } from '../recognition/recognition-export-contributors';
import { ResourceFeedbackExportContributor } from '../resources/resources-export-contributors';
import { SafeSpacesExportContributor } from '../safe-space-nominations/safe-space-nominations-export-contributors';
import { SavedListsExportContributor } from '../saved/saved-export-contributors';
import {
  PersonaActivityExportContributor,
  PersonaAddressHistoryExportContributor,
  PersonaContentExportContributor,
} from '../subprofiles/subprofiles-export-contributors';
import { StaffRolesExportContributor } from '../users/users-export-contributors';
import { VerificationExportContributor } from '../verification/verification-export-contributors';
import { VolunteeringRolesExportContributor } from '../volunteering/volunteering-export-contributors';
import { AccountRequestsExportContributor } from './account-export-contributors';
import { AccountExportService } from './account-export.service';
import { ARCHIVE_KEY_ORDER } from './archive-key-order';
import {
  DataExportContribution,
  exportContributorOptionsOf,
} from './data-export-contributor';
import { EXPORT_CSV_CATEGORIES } from './export-archive';

/**
 * Registry checks for the Art. 20 export that read the app's own lists
 * (`ARCHIVE_KEY_ORDER`, `EXPORT_CSV_CATEGORIES`, the `@ExportContributor`
 * mark). Which class writes which key, under which category and in which
 * order, is pinned by `data-export-archive-layout.spec.ts`.
 */

const MEMBER_ID = 'user-1';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<
    Record<'find' | 'findOne' | 'createQueryBuilder', jest.Mock>
  >,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

/** What one repository stub was asked: its finder `where` options in call
 *  order, and every `where`/`andWhere` of the query builders it handed out. */
interface RepositoryLog {
  finderWheres: unknown[];
  builderConditions: string[];
  builderParameters: unknown[];
}

const BUILDER_CHAIN_METHODS = [
  'innerJoin',
  'leftJoin',
  'where',
  'andWhere',
  'orderBy',
  'addOrderBy',
  'addSelect',
] as const;

/**
 * A repository that holds nothing for anyone and logs how it was queried.
 * `find` resolves `[]`, `findOne` resolves null, and a query builder's
 * `getMany`/`getOne` resolve `[]`/null, unless `builderRows` says otherwise.
 */
function recordingRepository<Entity extends object>(
  log: RepositoryLog = {
    finderWheres: [],
    builderConditions: [],
    builderParameters: [],
  },
  builderRows: unknown[] = [],
): Repository<Entity> {
  const createQueryBuilder = jest.fn(() => {
    const builder: Record<string, jest.Mock> = {
      getMany: jest.fn().mockResolvedValue(builderRows),
      getOne: jest.fn().mockResolvedValue(builderRows[0] ?? null),
    };
    for (const method of BUILDER_CHAIN_METHODS) {
      builder[method] = jest.fn((...args: unknown[]) => {
        if (method === 'where' || method === 'andWhere') {
          log.builderConditions.push(String(args[0]));
          log.builderParameters.push(args[1]);
        }
        return builder;
      });
    }
    return builder;
  });
  return repositoryWith<Entity>({
    find: jest.fn((options: { where?: unknown }) => {
      log.finderWheres.push(options.where);
      return Promise.resolve([]);
    }),
    findOne: jest.fn((options: { where?: unknown }) => {
      log.finderWheres.push(options.where);
      return Promise.resolve(null);
    }),
    createQueryBuilder,
  });
}

/** A repository that holds nothing for anyone. */
function emptyRepository<Entity extends object>(): Repository<Entity> {
  return recordingRepository<Entity>();
}

type ContributorClass = new (
  ...repositories: unknown[]
) => DataExportContribution;

/** A contributor whose every repository is empty. */
function withEmptyRepositories(
  contributorClass: Type<DataExportContribution>,
): DataExportContribution {
  const constructable = contributorClass as unknown as ContributorClass;
  const repositories = Array.from({ length: constructable.length }, () =>
    emptyRepository(),
  );
  return new constructable(...repositories);
}

/** The core sections' archive keys, read off a service whose repositories
 *  are never touched (`coreContributions` only builds closures). */
function coreArchiveKeys(): string[] {
  const constructable = AccountExportService as unknown as new (
    ...dependencies: unknown[]
  ) => AccountExportService;
  const service = new constructable(
    ...Array.from({ length: constructable.length }, () => ({})),
  ) as unknown as { coreContributions(): DataExportContribution[] };
  return service
    .coreContributions()
    .map((contribution) => contribution.archiveKey);
}

describe('CSV files of the Art. 20 archive', () => {
  it('gives every archive key a csv file in archive order, media aside', () => {
    expect([...EXPORT_CSV_CATEGORIES]).toEqual([
      ...coreArchiveKeys(),
      ...ARCHIVE_KEY_ORDER.filter((archiveKey) => archiveKey !== 'media'),
    ]);
  });
});

/**
 * How one constructor repository must be filtered to the member: the
 * `where` of each finder call in order, the conditions of its query builder,
 * or `dependent` for a repository read only once its parent returned rows
 * (covered by the class's own test).
 */
type OwnerFilter = { finds: unknown[] } | { builder: string[] } | 'dependent';

const finds = (...wheres: unknown[]): OwnerFilter => ({ finds: wheres });
const builder = (...conditions: string[]): OwnerFilter => ({
  builder: conditions,
});
const byColumn = (column: string) => ({ [column]: MEMBER_ID });
const either = (...columns: string[]) => columns.map(byColumn);

/** Every contributor's owner filter, one entry per constructor repository. */
const OWNER_FILTERS: [Type<DataExportContribution>, OwnerFilter[]][] = [
  [MemberPreferencesExportContributor, [finds(byColumn('userId'))]],
  [
    ProfileSectionsExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('ownerId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
    ],
  ],
  [
    HandlesExportContributor,
    [finds(byColumn('userId')), finds(byColumn('previousOwnerUserId'))],
  ],
  [
    BoardExportContributor,
    [finds(byColumn('userId')), finds(byColumn('responderId'))],
  ],
  [
    VerificationExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
    ],
  ],
  [JoinApplicationExportContributor, [builder('invite.acceptedBy = :userId')]],
  [StaffRolesExportContributor, [finds(byColumn('userId'))]],
  [
    MessageActivityExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(either('inviterId', 'inviteeId')),
      finds(byColumn('userId')),
    ],
  ],
  [PinnedMessagesExportContributor, [finds(byColumn('pinnedBy'))]],
  [
    ForumActivityExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      builder('edit.editorId = :userId', 'post.authorId = :userId'),
      finds(byColumn('coAuthorId')),
      builder('thread.authorId = :userId'),
      builder('thread.authorId = :userId'),
    ],
  ],
  [CommunityMembershipsExportContributor, [finds(byColumn('userId'))]],
  [
    CommunityActivityExportContributor,
    [
      finds(byColumn('userId')),
      finds(either('invitedByUserId', 'invitedUserId')),
      finds(byColumn('createdByUserId')),
      builder('edit.editorId = :userId', 'post.authorId = :userId'),
      builder('edit.editorId = :userId', 'reply.authorId = :userId'),
    ],
  ],
  [
    CommunityRequestsExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('requestedByUserId')),
      finds(byColumn('requestedByUserId')),
      finds(byColumn('requestedByUserId')),
      finds(byColumn('memberId')),
    ],
  ],
  [
    FeedPreferencesExportContributor,
    [finds(byColumn('userId')), finds(byColumn('userId'))],
  ],
  [EventPreferencesExportContributor, [finds(byColumn('userId'))]],
  [HiddenEventCommunitiesExportContributor, [finds(byColumn('userId'))]],
  [
    EventParticipationExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(either('inviterId', 'inviteeId')),
      finds(either('inviterId', 'inviteeId')),
      finds(byColumn('authorId')),
      finds(byColumn('uploaderId')),
      finds(byColumn('hostId')),
    ],
  ],
  [ConnectionNotesExportContributor, [finds(byColumn('authorId'))]],
  [SuggestionDismissalsExportContributor, [finds(byColumn('userId'))]],
  [InvitesSentExportContributor, [finds(byColumn('inviterId'))]],
  [
    AccountRequestsExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
    ],
  ],
  [
    RecognitionExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
    ],
  ],
  [WatchHistoryExportContributor, [finds(byColumn('userId'))]],
  [SavedListsExportContributor, [finds(byColumn('userId')), 'dependent']],
  [CollectionsExportContributor, [finds(byColumn('ownerId')), 'dependent']],
  [DraftsExportContributor, [finds(byColumn('userId'))]],
  [GroupListingsExportContributor, [finds(byColumn('postedByUserId'))]],
  [
    LandlordsExportContributor,
    [finds(byColumn('userId')), finds(byColumn('submittedByUserId'))],
  ],
  [LandlordRecommendationsExportContributor, [finds(byColumn('authorUserId'))]],
  [
    ResourceFeedbackExportContributor,
    [finds(byColumn('memberId')), finds(byColumn('memberId'))],
  ],
  [
    ListingActivityExportContributor,
    [
      finds(byColumn('claimantId')),
      finds(byColumn('suggestedByUserId')),
      finds(byColumn('offereeId')),
      finds(either('userId', 'invitedByUserId')),
      finds(byColumn('senderId')),
      finds(byColumn('voterId')),
      finds(byColumn('userId')),
    ],
  ],
  [
    SafeSpacesExportContributor,
    [
      finds(byColumn('nominatorId')),
      finds(byColumn('flaggerId')),
      finds(byColumn('voucherId')),
    ],
  ],
  [
    BarterExportContributor,
    [finds(byColumn('ownerId')), finds(byColumn('proposerId'))],
  ],
  [
    WorkExportContributor,
    [
      finds(byColumn('ownerId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      finds(either('submittedById', 'ownerUserId')),
      finds(byColumn('posterId')),
      finds(byColumn('applicantId')),
    ],
  ],
  [
    MagazineContributionsExportContributor,
    [
      finds(byColumn('authorId')),
      finds(byColumn('authorId')),
      finds(byColumn('authorId')),
      finds(byColumn('submitterId')),
      finds(byColumn('userId')),
      finds(byColumn('userId')),
      'dependent',
    ],
  ],
  [MagazinePaymentsExportContributor, [builder('piece.writerId = :userId')]],
  [
    MagazineArticleVersionsExportContributor,
    [builder('author.userId = :userId')],
  ],
  [
    GovernanceActivityExportContributor,
    [
      finds(byColumn('memberId')),
      finds(byColumn('submittedById')),
      finds(byColumn('authorId')),
      finds(byColumn('memberId')),
      finds(byColumn('nominatorId')),
      finds(byColumn('submitterId')),
    ],
  ],
  [AppealsExportContributor, [finds(byColumn('appellantId'))]],
  [CardScansExportContributor, [finds(byColumn('userId')), 'dependent']],
  [
    VolunteeringRolesExportContributor,
    [
      finds(byColumn('posterId')),
      finds(byColumn('userId')),
      finds(byColumn('memberId')),
    ],
  ],
  [
    PersonaActivityExportContributor,
    [
      finds(byColumn('userId')),
      finds(byColumn('endorserId')),
      finds(byColumn('followerId')),
      finds(either('invitedByUserId', 'invitedUserId')),
    ],
  ],
  [PersonaAddressHistoryExportContributor, [finds(byColumn('previousUserId'))]],
  [
    PersonaContentExportContributor,
    [
      builder('(subprofile.userId = :userId OR coOwner.id IS NOT NULL)'),
      builder('(subprofile.userId = :userId OR coOwner.id IS NOT NULL)'),
      builder('(subprofile.userId = :userId OR coOwner.id IS NOT NULL)'),
      builder('(subprofile.userId = :userId OR coOwner.id IS NOT NULL)'),
    ],
  ],
];

describe('owner filters', () => {
  it('lists every entity-audit contributor, each marked for the registry, in archive key order', () => {
    const firstIndex = ARCHIVE_KEY_ORDER.indexOf('preferences');
    const lastIndex = ARCHIVE_KEY_ORDER.indexOf('personaContent');

    expect(
      OWNER_FILTERS.map(
        ([contributorClass]) =>
          withEmptyRepositories(contributorClass).archiveKey,
      ),
    ).toEqual(ARCHIVE_KEY_ORDER.slice(firstIndex, lastIndex + 1));
    for (const [contributorClass] of OWNER_FILTERS) {
      expect(exportContributorOptionsOf(contributorClass)).toBeDefined();
    }
  });

  it('builds an empty list or null for a member with no rows anywhere', async () => {
    for (const [contributorClass] of OWNER_FILTERS) {
      const result =
        await withEmptyRepositories(contributorClass).buildContribution(
          MEMBER_ID,
        );
      expect(result === null || (Array.isArray(result) && !result.length)).toBe(
        true,
      );
    }
  });

  it.each(
    OWNER_FILTERS.map(
      ([contributorClass, filters]) =>
        [contributorClass.name, contributorClass, filters] as const,
    ),
  )(
    '%s reads every repository by the member column alone',
    async (_name, contributorClass, filters) => {
      const constructable = contributorClass as unknown as ContributorClass;
      expect(filters).toHaveLength(constructable.length);
      const logs: RepositoryLog[] = filters.map(() => ({
        finderWheres: [],
        builderConditions: [],
        builderParameters: [],
      }));
      const contributor = new constructable(
        ...logs.map((log) => recordingRepository(log)),
      );

      await contributor.buildContribution(MEMBER_ID);

      filters.forEach((filter, index) => {
        const log = logs[index];
        if (filter === 'dependent' || !log) return;
        if ('finds' in filter) {
          expect(log.finderWheres).toEqual(filter.finds);
          return;
        }
        expect(log.builderConditions).toEqual(filter.builder);
        for (const parameters of log.builderParameters) {
          expect(parameters).toEqual({ userId: MEMBER_ID });
        }
      });
    },
  );
});
