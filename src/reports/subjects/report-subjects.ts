import { ReportSubjectType } from '../entities/report.entity';
import type { ReportSubjectDescriptor } from './report-subject-descriptor';
import { bySlug, byUuid } from './report-subject-descriptor';
import {
  CINEMA_TITLE_SUBJECT_SQL,
  COMMUNITY_GIFT_SQL,
  COMMUNITY_POST_SQL,
  COMMUNITY_REPLY_SQL,
  COMMUNITY_SQL,
  COMPANY_REVIEW_SQL,
  COMPANY_SQL,
  CONVERSATION_SQL,
  EVENT_PHOTO_SQL,
  EVENT_SQL,
  FLATMATE_PROFILE_SQL,
  FORUM_POST_SQL,
  GROUP_LISTING_SQL,
  HOUSING_LISTING_SQL,
  HOUSING_REVIEW_SQL,
  IDENTITY_SQL,
  JOB_SQL,
  LANDLORD_RECOMMENDATION_SQL,
  LANDLORD_SQL,
  LISTING_REVIEW_SQL,
  LISTING_SQL,
  MAGAZINE_COMMENT_SQL,
  MESSAGE_SQL,
  PERSONA_POST_SQL,
  PROFILE_BY_SLUG_SQL,
  PROFILE_BY_USER_ID_SQL,
  QUIZSHOW_ANSWER_SQL,
  QUIZSHOW_GAME_SNAPSHOT_SQL,
  QUIZSHOW_GAME_SQL,
  STUDIO_RELEASE_SQL,
  STUDIO_TRACK_SQL,
  SUBPROFILE_BY_ID_SQL,
  SUBPROFILE_BY_SLUG_SQL,
  VOLUNTEER_OPPORTUNITY_SQL,
} from './report-subject-lookup-statements';

/**
 * One descriptor per report subject type (see `./report-subject-descriptor.ts`).
 *
 * `reasons`: which reason codes are offered per subject type. Every subject
 * also gets `other`. Emergency severity (outing / doxxing) is derived
 * server-side (see `../report-severity.ts`): the reporter never chooses it.
 *
 * `hate_speech` sits right after `harassment` on every subject that offers
 * both (`post`, `reply`, `message`, `community`, `magazine_comment`), and it
 * belongs on the person-shaped subjects for the same reason it belongs on
 * their words: a member who uses a slur was, until now, filable only as
 * `discrimination`. The severity band is identical either way, so nothing
 * about the response changes. What changes is the taxonomy the moderation
 * queue and the transparency report are counted from, which previously said
 * the platform receives hate-speech reports about posts and none about
 * people.
 *
 * `lookups`: read by `ReportSubjectResolverService`, weakest first, so a later
 * lookup wins a merge.
 */
export const REPORT_SUBJECTS: Readonly<
  Record<ReportSubjectType, ReportSubjectDescriptor>
> = {
  [ReportSubjectType.Member]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'unwanted_contact',
      'impersonation',
      'discrimination',
      'other',
    ],
    // Addressed by profile slug or by user id depending on where the report
    // was filed (see `Report`'s entity doc). The slug lookup wins a collision,
    // mirroring the `[{ slug }, { userId }]` where-array
    // `AccountEnforcementService.resolveReportedProfile` has always used, so
    // the read path and the enforcement path resolve the same person.
    lookups: [byUuid(PROFILE_BY_USER_ID_SQL), bySlug(PROFILE_BY_SLUG_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`excludeTakenDownMembers` and `applyMemberVisibilityGates` (`common/member-visibility-boundary.ts`) drop a taken-down member from member reads.',
    },
    fanOut: {
      reportedMember: 'member_by_slug_or_user_id',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: true,
    isCopyrightRoutedToClaimForm: false,
  },
  [ReportSubjectType.Post]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'spam',
      'off_topic',
      // Funding & Grants: offered on every post here; the frontend shows it
      // only on posts in the funding category (`reportReasons.ts`).
      'funding_scam',
      'other',
    ],
    // Spans two tables: a community post (`community_posts`) and a forum post
    // (`forum_post`, which backs both a thread's opening post and its
    // replies). The frontend files both under the same subject type, so both
    // tables are read and merged. Ids are uuids from disjoint tables, so a
    // merge can never pick the wrong row.
    lookups: [
      byUuid(COMMUNITY_POST_SQL, 'markdown_lite'),
      byUuid(FORUM_POST_SQL),
    ],
    takedown: {
      isSupported: true,
      honouredBy:
        '`CommunityPostsService` and `ForumThreadsService` skip a hidden or removed post in their reads.',
    },
    fanOut: {
      reportedMember: 'community_or_forum_post_author',
      businessStaff: 'none',
      community: 'community_post',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  [ReportSubjectType.Reply]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'spam',
      'off_topic',
      // Funding & Grants: a reply under a fundraiser or an open call can push
      // its own payment route or a fake grant. Offered here like on `Post`; the
      // frontend shows it only in the funding category.
      'funding_scam',
      'other',
    ],
    // Spans two tables like `post`: a community reply
    // (`community_post_replies`) and a forum post (`forum_post`). Ids are
    // uuids from disjoint tables, so a merge can never pick the wrong row.
    lookups: [
      byUuid(COMMUNITY_REPLY_SQL, 'markdown_lite'),
      byUuid(FORUM_POST_SQL),
    ],
    takedown: {
      isSupported: true,
      honouredBy:
        '`CommunityPostsService` and `ForumThreadsService` skip a hidden or removed reply in their reads.',
    },
    fanOut: {
      reportedMember: 'community_or_forum_reply_author',
      businessStaff: 'none',
      community: 'community_reply',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  [ReportSubjectType.Venue]: {
    reasons: [
      'venue_safety',
      'discrimination',
      'venue_staff',
      'venue_accessibility',
      'other',
    ],
    // A `venue` report is filed from the safety form, which names no record
    // and files each incident under its own `unlinked:<uuid>` id
    // (`reports/unlinked-subject.ts`): the reporter describes the place in
    // prose. The local directory's venues are demo-only and have no table of
    // their own, so there is genuinely nobody to resolve, and this answers
    // with three nulls.
    lookups: [],
    takedown: {
      isSupported: false,
      refusal: 'nothing_to_hide',
      why: 'A venue report describes a place in prose and names no record, so there is nothing to hide.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: true,
    isCopyrightRoutedToClaimForm: false,
  },
  [ReportSubjectType.Message]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'unwanted_contact',
      'spam',
      'other',
    ],
    lookups: [byUuid(MESSAGE_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`notModeratedMessagePredicate` (`messaging/message-visibility-predicates.ts`) filters it out of message reads.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A whole community, reported by a member or an outsider. Shaped on `Post`,
  // the closest analogue: a community is a body of user-generated posting, and
  // the harms it can carry are the harms a post can carry. `outing` and
  // `doxxing` are the load-bearing additions. A community whose culture is to
  // name who turned up, or to circulate somebody's address, transition status
  // or old name, is the shape that needs the one-hour Emergency band, and
  // before this entry was widened the worst a reporter could say about it was
  // `hate_speech`, which tops out at Medium.
  [ReportSubjectType.Community]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'spam',
      'off_topic',
      'other',
    ],
    lookups: [bySlug(COMMUNITY_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`assertCommunityInteriorReadable` (`communities/community-read-gate.ts`) and the `CommunitiesService` reads refuse a taken-down community.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // `outing` and `doxxing` lead all three housing subjects for the same reason
  // they lead `Member` and `Message`: a landlord threatening to tell somebody's
  // family, or a flatmate posting their address, transition status or old name,
  // is the central physical danger in queer housing, and it is the only thing
  // here that earns the one-hour Emergency band (see `report-severity.ts`).
  // Without them a housing report topped out at High.
  [ReportSubjectType.Housing]: {
    reasons: [
      'outing',
      'doxxing',
      'housing_scam',
      'housing_unsafe',
      'not_affirming',
      'discrimination',
      'off_platform',
      'harassment',
      'other',
    ],
    lookups: [bySlug(HOUSING_LISTING_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`HousingDirectoryService` and `HousingListingsService` reads refuse a taken-down housing listing.',
    },
    fanOut: {
      reportedMember: 'housing_listing_owner_by_slug',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  [ReportSubjectType.Flatmate]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'not_affirming',
      'discrimination',
      'impersonation',
      'unwanted_contact',
      'other',
    ],
    lookups: [bySlug(FLATMATE_PROFILE_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`FlatmateDirectoryService` and `FlatmateProfilesService` reads refuse a taken-down flatmate profile.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  [ReportSubjectType.Landlord]: {
    reasons: [
      'outing',
      'doxxing',
      'not_affirming',
      'discrimination',
      'harassment',
      'hate_speech',
      'impersonation',
      'spam',
      'other',
    ],
    lookups: [bySlug(LANDLORD_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`LandlordsService.excludeModeratedLandlords` drops a taken-down landlord entry from directory reads.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // Business-directory listing (`src/listings`; a `src/housing-listings` row
  // files as `Housing`). No dedicated codes are introduced: every concern a
  // listing report is likely to raise already has a fitting existing code:
  // `housing_scam`'s "Scam or fake listing" label covers a listing that
  // doesn't exist / is fraudulent, `spam` covers self-promotion abuse,
  // `venue_safety` covers a safety incident at the business, `discrimination`
  // covers discriminatory or otherwise inappropriate content/practices, and
  // `other` (with the free-text `detail`) covers inaccurate/outdated info or
  // anything else.
  [ReportSubjectType.Listing]: {
    reasons: [
      'housing_scam',
      'spam',
      'venue_safety',
      'discrimination',
      'other',
    ],
    // `business` is the directory's public face of the very same `listings`
    // row a `listing` report names, addressed by the same slug.
    lookups: [bySlug(LISTING_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`DirectoryService.excludeModeratedListings` and `dropModeratedListings` skip it on every directory read.',
    },
    fanOut: {
      reportedMember: 'listing_owner_by_slug',
      businessStaff: 'listing_staff_by_slug',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // An event (`myevents` report-an-event flow on the frontend). No new codes:
  // `hate_speech` / `harassment` cover an abusive or threatening event or its
  // promotion, `discrimination` an exclusionary event, `spam` self-promotion
  // abuse, `venue_safety` a harassment/safety incident at the gathering,
  // `off_topic` "this shouldn't be here", and `other` (free-text) anything
  // else. Mirrors the frontend `SUBJECT_REASONS.event` exactly.
  [ReportSubjectType.Event]: {
    reasons: [
      'hate_speech',
      'harassment',
      'discrimination',
      'venue_safety',
      'spam',
      'off_topic',
      'other',
    ],
    lookups: [bySlug(EVENT_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`EVENT_READ_SURFACES` (src/events/event-read-surfaces.ts) filters a taken-down event out of event reads.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A business-directory business/company/job posting. Same shape as
  // `Listing`: `housing_scam`'s "Scam or fake listing" label covers a fake
  // business, `spam` self-promotion abuse, `venue_safety` a safety incident,
  // `discrimination` discriminatory content/practices, `other` inaccurate info.
  [ReportSubjectType.Business]: {
    reasons: [
      'housing_scam',
      'spam',
      'venue_safety',
      'discrimination',
      'other',
    ],
    // The same `listings` row a `listing` report names, by the same slug.
    lookups: [bySlug(LISTING_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`DirectoryService.excludeModeratedListings` and `dropModeratedListings` skip it on every directory read.',
    },
    fanOut: {
      reportedMember: 'listing_owner_by_slug',
      businessStaff: 'listing_staff_by_slug',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // An employer/company profile. `housing_scam` ("Scam or fake listing") a
  // fake company, `discrimination` a discriminatory employer, `harassment`
  // targeted abuse, `spam` self-promotion abuse, `other` anything else.
  [ReportSubjectType.Company]: {
    reasons: ['housing_scam', 'discrimination', 'harassment', 'spam', 'other'],
    lookups: [bySlug(COMPANY_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`CompaniesService.excludeModeratedCompanies` and `assertNotModerated` hide a taken-down company.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'company_staff_by_slug',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A job posting. `housing_scam` ("Scam or fake listing") a fake/fraudulent
  // job, `spam` self-promotion abuse, `discrimination` a discriminatory ad,
  // `harassment` targeted abuse, `other` anything else.
  [ReportSubjectType.Job]: {
    reasons: ['housing_scam', 'spam', 'discrimination', 'harassment', 'other'],
    lookups: [bySlug(JOB_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`JobsService.excludeModeratedJobs` filters a taken-down job out of job reads.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A member subprofile / persona. Person-shaped like `Member`/`Flatmate`, so
  // it carries the same set: `harassment`, `hate_speech` (a slur in a persona's
  // name, bio or pronouns), `impersonation` (a persona impersonating someone),
  // `discrimination`, `spam`, `payment_never_confirmed` (a Studio artist kept
  // a member's payment unconfirmed), and `other`.
  [ReportSubjectType.Subprofile]: {
    reasons: [
      'harassment',
      'hate_speech',
      'impersonation',
      'discrimination',
      'spam',
      // Studio purchases: an artist took a member's payment and did not confirm it.
      'payment_never_confirmed',
      'other',
    ],
    // Addressed by uuid from the persona page, but a slug is a legitimate
    // way to name a persona elsewhere, so both are read.
    lookups: [byUuid(SUBPROFILE_BY_ID_SQL), bySlug(SUBPROFILE_BY_SLUG_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`isSubprofileUnderTakedown` (`subprofiles/subprofile-takedown.ts`) and `SubprofilePublicReadService` hide a taken-down persona.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'subprofile_staff_by_uuid_or_slug',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A directory-listing review. No new codes: `harassment` covers an abusive
  // review, `hate_speech` a slur, `discrimination` a discriminatory one,
  // `housing_scam` ("Scam or fake listing") a fake/planted review, `spam`
  // self-promotion abuse, and `other` (free-text) anything else.
  [ReportSubjectType.Review]: {
    reasons: [
      'harassment',
      'hate_speech',
      'discrimination',
      'housing_scam',
      'spam',
      'other',
    ],
    // Spans THREE tables: `listing_reviews`, `company_reviews` and
    // `housing_reviews` all file under the single `review` code
    // (`DirectoryService.REVIEW_SUBJECT_TYPE`,
    // `CompaniesService.REVIEW_SUBJECT_TYPE`,
    // `HousingReviewsService.REVIEW_SUBJECT_TYPE` are the same string), and the
    // report carries only a uuid, so nothing on the wire says which table to
    // look in. Every one of the three ids is `uuid_generate_v4()` with no fixed
    // id anywhere in the seed or the migrations, so the merge cannot pick the
    // wrong row. Reusing one code was the right call and a fourth taxonomy
    // value would have been the wrong one; the company and housing lookups were
    // once simply missing, which left a company or housing review report
    // showing a moderator no excerpt and no author at all.
    lookups: [
      byUuid(LISTING_REVIEW_SQL),
      byUuid(COMPANY_REVIEW_SQL),
      byUuid(HOUSING_REVIEW_SQL),
    ],
    takedown: {
      isSupported: true,
      honouredBy:
        '`DirectoryService.excludeModeratedReviews`, `CompaniesService.excludeModeratedReviews` and `HousingReviewsService.dropModeratedReviews` skip a taken-down review.',
    },
    fanOut: {
      reportedMember: 'review_author',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A public reader comment on a magazine article (CNT-10). Same shape as
  // `Reply`: it's a small piece of user-generated text under a piece of
  // content, so the same reason set applies unchanged.
  [ReportSubjectType.MagazineComment]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'spam',
      'off_topic',
      'other',
    ],
    lookups: [byUuid(MAGAZINE_COMMENT_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`MagazineReaderCommentsService` filters a taken-down comment through `ContentModerationService.excludeHidden`.',
    },
    fanOut: {
      reportedMember: 'magazine_comment_author',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // One photograph in a gathering's album. `outing` and `doxxing` lead
  // deliberately: a photograph of a face at a queer event outs somebody in a
  // way a paragraph of text cannot, and it is the single most likely reason
  // anyone reaches for this control. `venue_safety` is absent because a photo
  // is not an incident at a place, and `off_topic` is absent because an album
  // has no topic to be off.
  [ReportSubjectType.EventPhoto]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'impersonation',
      'spam',
      'other',
    ],
    // ONE photograph out of a gathering's album, keyed by the photo's own
    // uuid. `event` beside it is a whole grain coarser and names the
    // gathering by slug, so the two never collide.
    lookups: [byUuid(EVENT_PHOTO_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`EventPhotosService.excludeModeratedPhotos` and `isPhotoTakenDown` hide a taken-down photo from the album.',
    },
    fanOut: {
      reportedMember: 'event_photo_uploader',
      businessStaff: 'none',
      community: 'event_photo_gathering',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // One tenant's recommendation of a landlord. The same set the whole
  // `Landlord` entry carries, unchanged and deliberately so: a complaint about
  // a single recommendation raises exactly the concerns a complaint about the
  // entry raises, and the only thing that differs is how much gets taken down
  // when a moderator acts. Keeping the sets identical also means a moderator
  // reading the two never has to learn which codes exist at which grain.
  [ReportSubjectType.LandlordRecommendation]: {
    reasons: [
      'outing',
      'doxxing',
      'not_affirming',
      'discrimination',
      'harassment',
      'hate_speech',
      'impersonation',
      'spam',
      'other',
    ],
    // ONE tenant's recommendation of a landlord, keyed by the
    // recommendation's own uuid. `landlord` names the whole directory entry
    // by slug, and acting on that would take down every other tenant's
    // warning about the same landlord.
    lookups: [byUuid(LANDLORD_RECOMMENDATION_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`LandlordsService.excludeModeratedRecommendations` and `dropModeratedRecommendations` skip a taken-down recommendation.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // ONE volunteering opportunity. Shaped on `Job`, the nearest neighbour, with
  // four codes a paid-work ad does not carry.
  //
  // `not_affirming` is the load-bearing one, and it is why this entry could
  // not simply reuse `Job`'s set. Volunteering is unpaid time handed to an
  // organization on the strength of it being safe to be queer around, and the
  // pledge is what that promise is made of, so breaking it is the central
  // complaint this subject exists to carry.
  //
  // `venue_safety` is here because volunteering puts a member in a room with
  // strangers at a real address on a stated date, which is a place where an
  // incident happens. A directory listing is a page; a shift is somewhere you
  // go.
  //
  // `outing` and `doxxing` are here for the reason they lead the housing
  // subjects: the copy on an opportunity is the poster's prose about who is
  // involved, and a page naming the people who run an HIV service or a trans
  // support group outs them to everyone who reads it. Without these two the
  // strongest thing a reporter could say about that page is `discrimination`,
  // which tops out at Medium, and it belongs in the one-hour Emergency band.
  //
  // The rest are the directory family's usual set: `housing_scam` carries the
  // "Scam or fake listing" label every fake posting files under, `harassment`
  // targeted abuse in the posting, `spam` self-promotion abuse, and `other`
  // (free-text) anything else.
  [ReportSubjectType.Volunteering]: {
    reasons: [
      'outing',
      'doxxing',
      'not_affirming',
      'discrimination',
      'venue_safety',
      'harassment',
      'housing_scam',
      'spam',
      'other',
    ],
    // ONE volunteering opportunity, by slug. `job` is the neighbour to keep it
    // distinct from: that is a slug in the paid work directory (`jobs`), a
    // different table, so a shared lookup would silently resolve a
    // volunteering report against a job of the same slug or against nothing
    // at all.
    lookups: [bySlug(VOLUNTEER_OPPORTUNITY_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`VolunteeringService.excludeModeratedOpportunities` filters a taken-down opportunity out of volunteering reads.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // PRD-356. A whole group conversation, shaped exactly like `Community`:
  // both are a body of member-generated activity a reporter is naming as a
  // whole, with no one message or post inside it singled out, and the harms
  // are the same set. `outing`/`doxxing` lead for the same reason they lead
  // `Community`: a group whose culture is to circulate someone's address,
  // transition status or old name is the shape that earns the one-hour
  // Emergency band.
  [ReportSubjectType.Conversation]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'spam',
      'off_topic',
      'other',
    ],
    // PRD-356: a GROUP conversation, addressed by the conversation's own
    // uuid. `author` is the current owner (the one participant whose role
    // is `owner` and who has not left), falling back to `created_by` for
    // the rare case a group has none seated (the owner left with no
    // successor); see `CONVERSATION_SQL`. `excerpt` is the group's title,
    // mirroring `community`'s use of its display name. A DM never resolves
    // here: `kind = 'group'` in the WHERE clause keeps a `conversation`
    // subject id that happens to name a DM thread answering `UNRESOLVED`,
    // the same "nobody to guess at" answer `Venue` gives.
    lookups: [byUuid(CONVERSATION_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'moderated_one_message_at_a_time',
      why: 'A group conversation is moderated one `message` at a time.',
    },
    fanOut: {
      reportedMember: 'conversation_owner',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // A business-mailbox identity, reported by its customer from their thread
  // with it. The `Listing`/`Business` set, because the thing reported is the
  // same business, plus the three codes a conversation adds: a business
  // replying in a thread can harass a customer, use a slur at them, or keep
  // writing after being asked to stop. Those three lead, since the thread is
  // where this report is filed from.
  [ReportSubjectType.Identity]: {
    reasons: [
      'harassment',
      'hate_speech',
      'unwanted_contact',
      'housing_scam',
      'spam',
      'venue_safety',
      'discrimination',
      'other',
    ],
    // A business-mailbox identity, addressed by the identity's uuid. The
    // author is the entity's owner, the person a `listing` report on the
    // same listing already names, and nobody for an ownerless listing. The
    // excerpt is the business's display name. An identity whose entity was
    // deleted has cascaded away with it and answers `UNRESOLVED`, like
    // `Venue`; the filing-time snapshot keeps the facts. See `IDENTITY_SQL`.
    lookups: [byUuid(IDENTITY_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'moderated_through_owning_entity',
      why: 'A mailbox identity is moderated through the `listing`, `business` or `company` behind it.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'identity_staff',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // PRD-443. ONE room shared inside a housing group. The `Housing` set,
  // unchanged: a group room is the same kind of advert for the same kind of
  // home, so a reader raises the same concerns about it, and a moderator
  // reading the two queues never has to learn which codes exist where.
  [ReportSubjectType.GroupListing]: {
    reasons: [
      'outing',
      'doxxing',
      'housing_scam',
      'housing_unsafe',
      'not_affirming',
      'discrimination',
      'off_platform',
      'harassment',
      'other',
    ],
    // PRD-443: ONE room shared inside a housing group, keyed by the room's
    // own uuid. `housing` names a member listing by slug in a different
    // table, so the two never collide. See `GROUP_LISTING_SQL`.
    lookups: [byUuid(GROUP_LISTING_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`HousingGroupsService.listVisibleListings` and its enquiry path skip a group room with a hidden or removed row.',
    },
    fanOut: {
      reportedMember: 'group_listing_poster',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // Studio v1: one release. Its lyrics, liner notes and cover are a member's
  // own words and images, so it carries the outing and doxxing codes a post
  // does, plus `impersonation` for music posted under someone else's name.
  [ReportSubjectType.StudioRelease]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'impersonation',
      'copyright',
      'discrimination',
      'untagged_explicit',
      'spam',
      'other',
    ],
    // Studio v1: one release, keyed by its uuid. See `STUDIO_RELEASE_SQL`.
    lookups: [byUuid(STUDIO_RELEASE_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'dedicated_admin_route',
      why: 'Staff act through `POST /admin/studio/releases/:id/takedown`, and a generic `hide_content` would write a row no Studio read consults.',
    },
    fanOut: {
      reportedMember: 'studio_release_owners',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: true,
  },
  // Studio v3: one persona post, a member's own words and photo, so it
  // carries the outing and doxxing codes a post does.
  [ReportSubjectType.PersonaPost]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'impersonation',
      'discrimination',
      'spam',
      'other',
    ],
    // Studio v3: one persona post, keyed by its uuid. See `PERSONA_POST_SQL`.
    lookups: [byUuid(PERSONA_POST_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'dedicated_admin_route',
      why: 'Staff act through `POST /admin/persona-posts/:postId/remove`.',
    },
    fanOut: {
      reportedMember: 'persona_post_author',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // Studio safety and moderation: one track. `copyright` stays offered so
  // the reason list shows it and the report form can route it to the claim
  // form; filing it is refused (`studio_use_copyright_claim`).
  [ReportSubjectType.StudioTrack]: {
    reasons: [
      'hateful_lyrics',
      'untagged_explicit',
      'impersonation',
      'harassment',
      'outing',
      'spam',
      'copyright',
      'other',
    ],
    // Studio safety: one track, keyed by its uuid. See `STUDIO_TRACK_SQL`.
    lookups: [byUuid(STUDIO_TRACK_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'dedicated_admin_route',
      why: 'Staff act through `POST /admin/studio/tracks/:id/mark-explicit`, `.../content-warnings` and the release takedown.',
    },
    fanOut: {
      // A track belongs to its release, so it is answered for by the same
      // persona owners.
      reportedMember: 'studio_release_owners',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: true,
  },
  // Pulse Live: a member's own words in a room of people who know them, so
  // outing and doxxing lead.
  [ReportSubjectType.QuizshowAnswer]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'discrimination',
      'spam',
      'other',
    ],
    // Pulse Live: one revealed answer, keyed by its uuid. See
    // `QUIZSHOW_ANSWER_SQL`.
    lookups: [byUuid(QUIZSHOW_ANSWER_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'moderated_in_room_and_on_account',
      why: 'Hosts hide an answer in the room and staff act on the account.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // Pulse Live game: the title, rounds and questions of one game session.
  [ReportSubjectType.QuizshowGame]: {
    reasons: [
      'hate_speech',
      'harassment',
      'discrimination',
      'outing',
      'doxxing',
      'untagged_explicit',
      'spam',
      'other',
    ],
    // Pulse Live: one game session, keyed by the session uuid. The filed
    // snapshot is the weaker source and the live game wins. See
    // `QUIZSHOW_GAME_SQL` and `QUIZSHOW_GAME_SNAPSHOT_SQL`.
    lookups: [byUuid(QUIZSHOW_GAME_SNAPSHOT_SQL), byUuid(QUIZSHOW_GAME_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'moderated_in_room_and_on_account',
      why: 'Staff act on the account and through the admin Pulse Live routes.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // Community badges: one staff gift and its short note, filed only by the
  // member who received it.
  [ReportSubjectType.CommunityGift]: {
    reasons: [
      'harassment',
      'hate_speech',
      'discrimination',
      'outing',
      'doxxing',
      'spam',
      'other',
    ],
    // Community badges: one staff gift, keyed by its uuid. See
    // `COMMUNITY_GIFT_SQL`.
    lookups: [byUuid(COMMUNITY_GIFT_SQL)],
    takedown: {
      isSupported: true,
      honouredBy:
        '`removeCommunityGiftOnTakedown`, called from `ContentModerationService.applyAction`, sets `removed_at`, which every gift read honours.',
    },
    fanOut: {
      reportedMember: 'community_gift_sender',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
  // Cinema films: the film, its credits and its notes, filed by a member who
  // holds a Cinema grant.
  [ReportSubjectType.CinemaTitle]: {
    reasons: [
      'outing',
      'doxxing',
      'harassment',
      'hate_speech',
      'impersonation',
      'copyright',
      'discrimination',
      'untagged_explicit',
      'spam',
      'other',
    ],
    // Cinema: one film, keyed by its uuid. Films are staff-owned, so the
    // author stays null. See `CINEMA_TITLE_SUBJECT_SQL`.
    lookups: [byUuid(CINEMA_TITLE_SUBJECT_SQL)],
    takedown: {
      isSupported: false,
      refusal: 'dedicated_admin_route',
      why: 'Staff act through `POST /admin/cinema/titles/:id/take-down` with `reportId`.',
    },
    fanOut: {
      reportedMember: 'none',
      businessStaff: 'none',
      community: 'none',
    },
    isUnlinkedFilingAllowed: false,
    isCopyrightRoutedToClaimForm: false,
  },
};

/** Every subject type whose descriptor matches `predicate`, in enum order. */
export function subjectTypesWhere(
  predicate: (descriptor: ReportSubjectDescriptor) => boolean,
): ReportSubjectType[] {
  return Object.values(ReportSubjectType).filter((subjectType) =>
    predicate(REPORT_SUBJECTS[subjectType]),
  );
}

/** Whether a `hide_content` / `remove_content` can land on `subjectType`. */
export function isContentTakedownSupported(
  subjectType: ReportSubjectType,
): boolean {
  return REPORT_SUBJECTS[subjectType].takedown.isSupported;
}
