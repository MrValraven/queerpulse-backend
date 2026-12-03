import { SessionsExportContributor } from '../auth/auth-export-contributors';
import { BarterExportContributor } from '../barter/barter-export-contributors';
import {
  CinemaAccessRequestExportContributor,
  CinemaCreditsExportContributor,
  CinemaSubmissionsExportContributor,
  WatchHistoryExportContributor,
} from '../cinema/cinema-export-contributors';
import { CollectionsExportContributor } from '../collections/collections-export-contributors';
import {
  CommunitiesExportContributor,
  CommunityActivityExportContributor,
  CommunityMembershipsExportContributor,
  CommunityOwnershipOffersExportContributor,
  CommunityRequestsExportContributor,
} from '../communities/communities-export-contributors';
import {
  CommunityBadgesExportContributor,
  CommunityEventsAttendedExportContributor,
  CommunityGiftsReceivedExportContributor,
  CommunityGiftsSentExportContributor,
} from '../community-badges/community-badges-export-contributors';
import { WorkExportContributor } from '../companies/companies-export-contributors';
import { ConnectionNotesExportContributor } from '../connections/connections-export-contributors';
import {
  ConsentExportContributor,
  PolicyAcceptancesExportContributor,
} from '../consent/consent-export-contributors';
import { CreatorDraftsExportContributor } from '../creator-drafts/creator-drafts-export-contributors';
import { DraftsExportContributor } from '../drafts/drafts-export-contributors';
import {
  EventParticipationExportContributor,
  EventPreferencesExportContributor,
  HiddenEventCommunitiesExportContributor,
} from '../events/events-export-contributors';
import { FeedPreferencesExportContributor } from '../feed/feed-export-contributors';
import {
  FlatmateLikesExportContributor,
  FlatmateProfileExportContributor,
} from '../flatmate-profiles/flatmate-profiles-export-contributors';
import { ForumActivityExportContributor } from '../forum/forum-export-contributors';
import { GoTogetherExportContributor } from '../go-together/go-together-export-contributors';
import {
  GovernanceActivityExportContributor,
  GovernanceExportContributor,
} from '../governance/governance-export-contributors';
import { HandlesExportContributor } from '../handles/handles-export-contributors';
import {
  GroupJoinRequestsExportContributor,
  GroupListingsExportContributor,
} from '../housing-groups/housing-groups-export-contributors';
import { HousingExportContributor } from '../housing-listings/housing-listings-export-contributors';
import { HousingSavedSearchesExportContributor } from '../housing-saved-searches/housing-saved-searches-export-contributors';
import { HousingViewingsExportContributor } from '../housing-viewings/housing-viewings-export-contributors';
import { CoopJoinRequestsExportContributor } from '../housing/housing-export-contributors';
import { IdentitiesService } from '../identities/identities.service';
import {
  LandlordRecommendationsExportContributor,
  LandlordsExportContributor,
} from '../landlords/landlords-export-contributors';
import {
  ListingActivityExportContributor,
  ListingsExportContributor,
  ReviewsExportContributor,
} from '../listings/listings-export-contributors';
import {
  MagazineArticleVersionsExportContributor,
  MagazineContributionsExportContributor,
  MagazineExportContributor,
  MagazinePaymentsExportContributor,
} from '../magazine/magazine-export-contributors';
import { SuggestionDismissalsExportContributor } from '../member-suggestions/member-suggestions-export-contributors';
import {
  CardScansExportContributor,
  MembershipCardsExportContributor,
} from '../membership-cards/membership-cards-export-contributors';
import {
  InvitesSentExportContributor,
  JoinApplicationExportContributor,
} from '../membership/membership-export-contributors';
import {
  MessageActivityExportContributor,
  PinnedMessagesExportContributor,
} from '../messaging/messaging-export-contributors';
import { AppealsExportContributor } from '../moderation/moderation-export-contributors';
import {
  NotificationPreferencesExportContributor,
  NotificationsExportContributor,
} from '../notifications/notifications-export-contributors';
import { MemberPreferencesExportContributor } from '../preferences/preferences-export-contributors';
import {
  BoardExportContributor,
  ProfileNowHistoryExportContributor,
  ProfileSectionsExportContributor,
} from '../profiles/profiles-export-contributors';
import { PushDevicesExportContributor } from '../push/push-export-contributors';
import {
  QuizBadgeWinsExportContributor,
  QuizGameWinsExportContributor,
} from '../quiz-win-badges/quiz-win-badges-export-contributors';
import {
  QuizshowGamesExportContributor,
  QuizshowPlaysExportContributor,
} from '../quizshow/quizshow-export-contributors';
import { RecognitionExportContributor } from '../recognition/recognition-export-contributors';
import { ReportsFiledExportContributor } from '../reports/reports-export-contributors';
import { ResourceFeedbackExportContributor } from '../resources/resources-export-contributors';
import { SafeSpacesExportContributor } from '../safe-space-nominations/safe-space-nominations-export-contributors';
import {
  SavedExportContributor,
  SavedListsExportContributor,
} from '../saved/saved-export-contributors';
import {
  BlocksExportContributor,
  HiddenMembersExportContributor,
  MutesExportContributor,
} from '../social/social-export-contributors';
import {
  StudioAccessRequestExportContributor,
  StudioCopyrightClaimsExportContributor,
  StudioListeningExportContributor,
  StudioPersonaCreditsExportContributor,
  StudioPlaylistAdditionsExportContributor,
  StudioPlaylistFoldersExportContributor,
  StudioPlaylistSeatsExportContributor,
  StudioPlaylistsExportContributor,
  StudioPurchasesExportContributor,
  StudioReleaseDisputesExportContributor,
  StudioReleaseRemindersExportContributor,
  StudioSalesExportContributor,
} from '../studio/studio-export-contributors';
import { PersonaPostsExportContributor } from '../subprofile-posts/subprofile-posts-export-contributors';
import {
  PersonaActivityExportContributor,
  PersonaAddressHistoryExportContributor,
  PersonaContentExportContributor,
  SubprofilesExportContributor,
} from '../subprofiles/subprofiles-export-contributors';
import {
  PolicyStatusExportContributor,
  StaffRolesExportContributor,
} from '../users/users-export-contributors';
import { VerificationExportContributor } from '../verification/verification-export-contributors';
import {
  VolunteeringExportContributor,
  VolunteeringRolesExportContributor,
} from '../volunteering/volunteering-export-contributors';
import { AccountExportService } from './account-export.service';
import { ARCHIVE_KEY_ORDER } from './archive-key-order';
import {
  AccountRequestsExportContributor,
  MediaExportContributor,
} from './account-export-contributors';
import { DataExportContribution } from './data-export-contributor';
import {
  DiscoveredExportContributor,
  orderExportContributors,
} from './export-contributor-registry';

/**
 * Pins the Art. 20 archive layout as it stood before each domain module took
 * over its own export contributors (C5, 2026-12-03): which contributor writes
 * which archive key, under which request category, in which order.
 *
 * The rows keep the build order the pre-C5 contributor list gave, and
 * `CONTRIBUTOR_CLASSES_IN_BUILD_ORDER` below states it again with each class
 * imported from its domain file. A move that drops a contributor, renames a
 * key, changes a category or reorders the JSON archive fails here. The fields
 * each contributor writes stay pinned by that contributor's own spec.
 */
const PINNED_CONTRIBUTOR_LAYOUT: ReadonlyArray<
  readonly [className: string, category: string, archiveKey: string]
> = [
  ['SubprofilesExportContributor', 'subprofiles', 'subprofiles'],
  ['ListingsExportContributor', 'listings', 'listings'],
  ['HousingExportContributor', 'housing', 'housing'],
  ['FlatmateProfileExportContributor', 'housing', 'flatmateProfile'],
  ['HousingViewingsExportContributor', 'housing', 'viewings'],
  ['GroupJoinRequestsExportContributor', 'housing', 'groupJoinRequests'],
  ['CoopJoinRequestsExportContributor', 'housing', 'coopJoinRequests'],
  ['FlatmateLikesExportContributor', 'housing', 'flatmateLikes'],
  ['HousingSavedSearchesExportContributor', 'housing', 'savedSearches'],
  ['SavedExportContributor', 'saved', 'saved'],
  ['NotificationsExportContributor', 'notifications', 'notifications'],
  ['PushDevicesExportContributor', 'notifications', 'pushDevices'],
  [
    'NotificationPreferencesExportContributor',
    'notifications',
    'notificationPreferences',
  ],
  ['ConsentExportContributor', 'consent', 'consent'],
  ['PolicyAcceptancesExportContributor', 'consent', 'policyAcceptances'],
  ['PolicyStatusExportContributor', 'consent', 'policyStatus'],
  ['BlocksExportContributor', 'connections', 'blocks'],
  ['MutesExportContributor', 'connections', 'mutes'],
  ['HiddenMembersExportContributor', 'connections', 'hiddenMembers'],
  ['ReportsFiledExportContributor', 'reports', 'reportsFiled'],
  ['SessionsExportContributor', 'activityLog', 'sessions'],
  ['MembershipCardsExportContributor', 'membershipCards', 'membershipCards'],
  ['MagazineExportContributor', 'magazine', 'magazine'],
  ['CommunitiesExportContributor', 'communities', 'communities'],
  ['VolunteeringExportContributor', 'volunteering', 'volunteering'],
  ['GovernanceExportContributor', 'governance', 'governance'],
  ['ReviewsExportContributor', 'reviews', 'reviews'],
  ['ProfileNowHistoryExportContributor', 'nowHistory', 'nowHistory'],
  ['GoTogetherExportContributor', 'goTogether', 'go-together'],
  ['MemberPreferencesExportContributor', 'profile', 'preferences'],
  ['ProfileSectionsExportContributor', 'profile', 'profileSections'],
  ['HandlesExportContributor', 'profile', 'handles'],
  ['BoardExportContributor', 'profile', 'board'],
  ['VerificationExportContributor', 'profile', 'verification'],
  ['JoinApplicationExportContributor', 'profile', 'joinApplication'],
  ['StaffRolesExportContributor', 'profile', 'staffRoles'],
  ['MessageActivityExportContributor', 'messages', 'messageActivity'],
  ['PinnedMessagesExportContributor', 'messages', 'pinnedMessages'],
  ['ForumActivityExportContributor', 'forumPosts', 'forumActivity'],
  [
    'CommunityMembershipsExportContributor',
    'communities',
    'communityMemberships',
  ],
  ['CommunityActivityExportContributor', 'communities', 'communityActivity'],
  ['CommunityRequestsExportContributor', 'communities', 'communityRequests'],
  ['FeedPreferencesExportContributor', 'communities', 'feedPreferences'],
  ['EventPreferencesExportContributor', 'events', 'eventPreferences'],
  [
    'HiddenEventCommunitiesExportContributor',
    'events',
    'hiddenEventCommunities',
  ],
  ['EventParticipationExportContributor', 'events', 'eventParticipation'],
  ['ConnectionNotesExportContributor', 'connections', 'connectionNotes'],
  [
    'SuggestionDismissalsExportContributor',
    'connections',
    'suggestionDismissals',
  ],
  ['InvitesSentExportContributor', 'connections', 'invitesSent'],
  ['AccountRequestsExportContributor', 'activityLog', 'accountRequests'],
  ['RecognitionExportContributor', 'activityLog', 'recognition'],
  ['WatchHistoryExportContributor', 'activityLog', 'watchHistory'],
  ['SavedListsExportContributor', 'saved', 'savedLists'],
  ['CollectionsExportContributor', 'saved', 'collections'],
  ['DraftsExportContributor', 'saved', 'drafts'],
  ['GroupListingsExportContributor', 'housing', 'groupListings'],
  ['LandlordsExportContributor', 'housing', 'landlords'],
  [
    'LandlordRecommendationsExportContributor',
    'reviews',
    'landlordRecommendations',
  ],
  ['ResourceFeedbackExportContributor', 'reviews', 'resourceFeedback'],
  ['ListingActivityExportContributor', 'listings', 'listingActivity'],
  ['SafeSpacesExportContributor', 'listings', 'safeSpaces'],
  ['BarterExportContributor', 'listings', 'barter'],
  ['WorkExportContributor', 'listings', 'work'],
  [
    'MagazineContributionsExportContributor',
    'magazine',
    'magazineContributions',
  ],
  ['MagazinePaymentsExportContributor', 'magazine', 'magazinePayments'],
  [
    'MagazineArticleVersionsExportContributor',
    'magazine',
    'magazineArticleVersions',
  ],
  ['GovernanceActivityExportContributor', 'governance', 'governanceActivity'],
  ['AppealsExportContributor', 'reports', 'appeals'],
  ['CardScansExportContributor', 'membershipCards', 'cardScans'],
  ['VolunteeringRolesExportContributor', 'volunteering', 'volunteeringRoles'],
  ['PersonaActivityExportContributor', 'subprofiles', 'personaActivity'],
  [
    'PersonaAddressHistoryExportContributor',
    'subprofiles',
    'personaAddressHistory',
  ],
  ['PersonaContentExportContributor', 'subprofiles', 'personaContent'],
  ['StudioPlaylistsExportContributor', 'saved', 'studioPlaylists'],
  [
    'StudioPersonaCreditsExportContributor',
    'subprofiles',
    'studioPersonaCredits',
  ],
  [
    'StudioReleaseRemindersExportContributor',
    'saved',
    'studioReleaseReminders',
  ],
  ['PersonaPostsExportContributor', 'subprofiles', 'personaPosts'],
  ['StudioPlaylistSeatsExportContributor', 'saved', 'studioPlaylistSeats'],
  [
    'StudioPlaylistAdditionsExportContributor',
    'saved',
    'studioPlaylistAdditions',
  ],
  ['StudioPlaylistFoldersExportContributor', 'saved', 'studioPlaylistFolders'],
  [
    'StudioCopyrightClaimsExportContributor',
    'reports',
    'studioCopyrightClaims',
  ],
  [
    'StudioReleaseDisputesExportContributor',
    'reports',
    'studioReleaseDisputes',
  ],
  ['StudioListeningExportContributor', 'activityLog', 'studioListening'],
  ['StudioPurchasesExportContributor', 'activityLog', 'studioPurchases'],
  ['StudioSalesExportContributor', 'subprofiles', 'studioSales'],
  ['StudioAccessRequestExportContributor', 'profile', 'studioAccessRequest'],
  ['CreatorDraftsExportContributor', 'saved', 'creatorDrafts'],
  ['QuizshowPlaysExportContributor', 'events', 'quizshowPlays'],
  ['QuizshowGamesExportContributor', 'events', 'quizshowGames'],
  ['QuizBadgeWinsExportContributor', 'events', 'quizBadgeWins'],
  ['QuizGameWinsExportContributor', 'events', 'quizGameWins'],
  ['CommunityBadgesExportContributor', 'communities', 'communityBadges'],
  [
    'CommunityEventsAttendedExportContributor',
    'communities',
    'communityEventsAttended',
  ],
  [
    'CommunityGiftsReceivedExportContributor',
    'communities',
    'communityGiftsReceived',
  ],
  ['CommunityGiftsSentExportContributor', 'communities', 'communityGiftsSent'],
  [
    'CommunityOwnershipOffersExportContributor',
    'communities',
    'communityOwnershipOffers',
  ],
  ['CinemaAccessRequestExportContributor', 'profile', 'cinemaAccessRequest'],
  ['CinemaSubmissionsExportContributor', 'activityLog', 'cinemaSubmissions'],
  ['CinemaCreditsExportContributor', 'subprofiles', 'cinemaCredits'],
  ['MediaExportContributor', 'media', 'media'],
];

/** The seven core sections `AccountExportService` builds itself, in order. */
const PINNED_CORE_LAYOUT: ReadonlyArray<
  readonly [category: string, archiveKey: string]
> = [
  ['profile', 'profile'],
  ['messages', 'messages'],
  ['messages', 'reportedConversations'],
  ['forumPosts', 'posts'],
  ['events', 'events'],
  ['connections', 'connections'],
  ['activityLog', 'activity'],
];

type ContributorClass = new (
  ...dependencies: never[]
) => DataExportContribution;

/** Every domain contributor class, in the pinned build order. */
const CONTRIBUTOR_CLASSES_IN_BUILD_ORDER: readonly ContributorClass[] = [
  SubprofilesExportContributor,
  ListingsExportContributor,
  HousingExportContributor,
  FlatmateProfileExportContributor,
  HousingViewingsExportContributor,
  GroupJoinRequestsExportContributor,
  CoopJoinRequestsExportContributor,
  FlatmateLikesExportContributor,
  HousingSavedSearchesExportContributor,
  SavedExportContributor,
  NotificationsExportContributor,
  PushDevicesExportContributor,
  NotificationPreferencesExportContributor,
  ConsentExportContributor,
  PolicyAcceptancesExportContributor,
  PolicyStatusExportContributor,
  BlocksExportContributor,
  MutesExportContributor,
  HiddenMembersExportContributor,
  ReportsFiledExportContributor,
  SessionsExportContributor,
  MembershipCardsExportContributor,
  MagazineExportContributor,
  CommunitiesExportContributor,
  VolunteeringExportContributor,
  GovernanceExportContributor,
  ReviewsExportContributor,
  ProfileNowHistoryExportContributor,
  GoTogetherExportContributor,
  MemberPreferencesExportContributor,
  ProfileSectionsExportContributor,
  HandlesExportContributor,
  BoardExportContributor,
  VerificationExportContributor,
  JoinApplicationExportContributor,
  StaffRolesExportContributor,
  MessageActivityExportContributor,
  PinnedMessagesExportContributor,
  ForumActivityExportContributor,
  CommunityMembershipsExportContributor,
  CommunityActivityExportContributor,
  CommunityRequestsExportContributor,
  FeedPreferencesExportContributor,
  EventPreferencesExportContributor,
  HiddenEventCommunitiesExportContributor,
  EventParticipationExportContributor,
  ConnectionNotesExportContributor,
  SuggestionDismissalsExportContributor,
  InvitesSentExportContributor,
  AccountRequestsExportContributor,
  RecognitionExportContributor,
  WatchHistoryExportContributor,
  SavedListsExportContributor,
  CollectionsExportContributor,
  DraftsExportContributor,
  GroupListingsExportContributor,
  LandlordsExportContributor,
  LandlordRecommendationsExportContributor,
  ResourceFeedbackExportContributor,
  ListingActivityExportContributor,
  SafeSpacesExportContributor,
  BarterExportContributor,
  WorkExportContributor,
  MagazineContributionsExportContributor,
  MagazinePaymentsExportContributor,
  MagazineArticleVersionsExportContributor,
  GovernanceActivityExportContributor,
  AppealsExportContributor,
  CardScansExportContributor,
  VolunteeringRolesExportContributor,
  PersonaActivityExportContributor,
  PersonaAddressHistoryExportContributor,
  PersonaContentExportContributor,
  StudioPlaylistsExportContributor,
  StudioPersonaCreditsExportContributor,
  StudioReleaseRemindersExportContributor,
  PersonaPostsExportContributor,
  StudioPlaylistSeatsExportContributor,
  StudioPlaylistAdditionsExportContributor,
  StudioPlaylistFoldersExportContributor,
  StudioCopyrightClaimsExportContributor,
  StudioReleaseDisputesExportContributor,
  StudioListeningExportContributor,
  StudioPurchasesExportContributor,
  StudioSalesExportContributor,
  StudioAccessRequestExportContributor,
  CreatorDraftsExportContributor,
  QuizshowPlaysExportContributor,
  QuizshowGamesExportContributor,
  QuizBadgeWinsExportContributor,
  QuizGameWinsExportContributor,
  CommunityBadgesExportContributor,
  CommunityEventsAttendedExportContributor,
  CommunityGiftsReceivedExportContributor,
  CommunityGiftsSentExportContributor,
  CommunityOwnershipOffersExportContributor,
  CinemaAccessRequestExportContributor,
  CinemaSubmissionsExportContributor,
  CinemaCreditsExportContributor,
  MediaExportContributor,
];

/** The request category ids the export page offers (`dataExport.data.ts`). */
const REQUEST_CATEGORIES = [
  'profile',
  'subprofiles',
  'nowHistory',
  'messages',
  'forumPosts',
  'communities',
  'events',
  'goTogether',
  'connections',
  'reports',
  'housing',
  'listings',
  'magazine',
  'reviews',
  'volunteering',
  'governance',
  'membershipCards',
  'activityLog',
  'saved',
  'notifications',
  'consent',
  'media',
];

/** Builds a contributor with no dependencies: only its key fields are read. */
function keyFieldsOf(
  contributorClass: ContributorClass,
): DataExportContribution {
  return new contributorClass();
}

describe('Art. 20 archive layout (pinned before the C5 move)', () => {
  it('keeps every contributor with its category and archive key, in build order', () => {
    const layout = CONTRIBUTOR_CLASSES_IN_BUILD_ORDER.map(
      (contributorClass) => {
        const contributor = keyFieldsOf(contributorClass);
        return [
          contributorClass.name,
          contributor.category,
          contributor.archiveKey,
        ] as const;
      },
    );

    expect(layout).toEqual(PINNED_CONTRIBUTOR_LAYOUT);
  });

  it('orders the discovered contributors into the pinned layout, whatever order discovery found them in', () => {
    const discovered = [...CONTRIBUTOR_CLASSES_IN_BUILD_ORDER]
      .reverse()
      .map((contributorClass): DiscoveredExportContributor => ({
        className: contributorClass.name,
        moduleName: 'DiscoveredModule',
        isSingleton: true,
        instance: keyFieldsOf(contributorClass),
      }));

    const ordered = orderExportContributors(discovered, ARCHIVE_KEY_ORDER);

    expect(
      ordered.map(
        (contributor) =>
          [
            contributor.constructor.name,
            contributor.category,
            contributor.archiveKey,
          ] as const,
      ),
    ).toEqual(PINNED_CONTRIBUTOR_LAYOUT);
  });

  it('files every section under a request category the export page offers', () => {
    const categories = [
      ...PINNED_CORE_LAYOUT.map(([category]) => category),
      ...PINNED_CONTRIBUTOR_LAYOUT.map(([, category]) => category),
    ];

    for (const category of categories) {
      expect(REQUEST_CATEGORIES).toContain(category);
    }
  });

  it('orders the archive keys exactly as the pinned build order', () => {
    expect([...ARCHIVE_KEY_ORDER]).toEqual(
      PINNED_CONTRIBUTOR_LAYOUT.map(([, , archiveKey]) => archiveKey),
    );
  });

  it('gives every archive key to exactly one contributor', () => {
    const archiveKeys = [
      ...PINNED_CORE_LAYOUT.map(([, archiveKey]) => archiveKey),
      ...ARCHIVE_KEY_ORDER,
    ];

    expect(new Set(archiveKeys).size).toBe(archiveKeys.length);
  });

  it('builds the seven core sections first, unchanged', () => {
    const unusedRepository = {} as never;
    const service = new AccountExportService(
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      unusedRepository,
      {} as IdentitiesService,
      [],
    );
    const coreContributions = (
      service as unknown as {
        coreContributions(): DataExportContribution[];
      }
    ).coreContributions();

    expect(
      coreContributions.map(
        (contribution) =>
          [contribution.category, contribution.archiveKey] as const,
      ),
    ).toEqual(PINNED_CORE_LAYOUT);
  });
});
