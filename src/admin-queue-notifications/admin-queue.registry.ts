import { UserRole } from '../users/entities/user.entity';
import { StaffRoleId } from '../users/staff-roles.registry';

/**
 * Every admin review queue an item can LAND in, as one stable vocabulary.
 *
 * A queue is here when something arrives that somebody on staff then has to
 * answer. That is USUALLY a member's own action, and it was exclusively so
 * until PRD-270 added `guide_reviews`, where the arrival is made by time: a
 * guide's `review_due_on` passing is work landing on a curator's desk as
 * surely as a submission is, and the guides that have never been reviewed at
 * all are invisible to the public until one is opened. So /admin/resource-guides
 * is a queue in the only sense this file cares about, even though nobody
 * submitted anything.
 *
 * Consoles and libraries are still absent, because nothing lands in them
 * unbidden: /admin/media, /admin/topics, /admin/settings, /admin/governance,
 * /admin/press-kit, /admin/landing, /admin/status-incidents, /admin/org-tiers,
 * /admin/staff, /admin/invites, /admin/mod-response-templates, /admin/bots,
 * /admin/communities, /admin/resource-listings,
 * /admin/changemakers. Also absent for the same
 * reason, though each looks like a queue at a glance, are
 * /admin/volunteer-hours and /admin/guide-feedback: an attested hours total
 * and a helpful/not-helpful tally are both reports nobody decides, not rows
 * waiting on staff.
 *
 * Three queues that DO receive arrivals are also absent, because each already
 * has a notification type of its own and a second one would double it:
 * reports (`ReportFiled`, which additionally branches copy and push on
 * `reports.severity`), ban-evasion escalations
 * (`BanEvasionEscalationRaised`), and community owner review requests
 * (`CommunityOwnerReviewRequested`).
 *
 * Values are the wire contract with the frontend's `payload.queue`, so treat
 * them as append-only: add a key when a queue is added, never rename one, or
 * old rows stop resolving to a label and to a deep link.
 */
export enum AdminQueueKey {
  InviteRequests = 'invite_requests',
  Appeals = 'appeals',
  BanRatifications = 'ban_ratifications',
  Verification = 'verification',
  Dsar = 'dsar',
  HousingListings = 'housing_listings',
  HousingGroupListings = 'housing_group_listings',
  LandlordIntroRequests = 'landlord_intro_requests',
  LandlordSuggestions = 'landlord_suggestions',
  Concerns = 'concerns',
  Intakes = 'intakes',
  LegalRequests = 'legal_requests',
  HousingCoopJoinRequests = 'housing_coop_join_requests',
  CommunityTagRequests = 'community_tag_requests',
  ReadingGroupProposals = 'reading_group_proposals',
  SafeSpaceNominations = 'safe_space_nominations',
  SafeSpaceFlags = 'safe_space_flags',
  ListingSubmissions = 'listing_submissions',
  ListingClaims = 'listing_claims',
  ListingEditSuggestions = 'listing_edit_suggestions',
  ResourceSuggestions = 'resource_suggestions',
  MagazineSubmissions = 'magazine_submissions',
  WriterApplications = 'writer_applications',
  CommissionInterests = 'commission_interests',
  PartnerApplications = 'partner_applications',
  ChangemakerNominations = 'changemaker_nominations',
  RoadmapIdeas = 'roadmap_ideas',
  /**
   * PRD-270. The one queue here whose arrivals are made by TIME rather than by
   * a member, and the exception the docstring above now names: a guide whose
   * `review_due_on` has passed, or that has never been reviewed at all.
   * `ResourceReviewSweeperService` announces them once per overdue period.
   */
  GuideReviews = 'guide_reviews',
  CommunitySpaceRequests = 'community_space_requests',
  /**
   * PRD-462. A request to join an access-gated housing group. The co-op
   * sibling (`HousingCoopJoinRequests`) always had a queue; this one reached
   * nobody until a steward happened to open the console.
   */
  HousingGroupJoinRequests = 'housing_group_join_requests',
  /**
   * RES-F6. A safety concern sent through the Contact form (PRD-452's
   * priority inquiry). It used to ring on `Intakes`, so the bell called it an
   * intake form and the console counted it nowhere. It shares
   * /admin/intakes, where the inquiry inbox lives, under its own name and
   * counter.
   */
  SafetyInquiries = 'safety_inquiries',
}

/** The lowest account tier that may work a queue. */
export type AdminQueueTier = UserRole.Moderator | UserRole.Admin;

export interface AdminQueueMeta {
  /** The frontend path the bell row deep-links to. */
  route: string;
  /**
   * `Moderator` means both staff tiers hear it; `Admin` means admins only.
   * Mirrors the `role: "mod"` route rules in the frontend's
   * `app/accessRules.ts`, which the route gate and the admin rail both read.
   */
  tier: AdminQueueTier;
  /**
   * Additive staff grants that reach this queue on their own. Mirrors the
   * `grantsThatOpen` route rules in the frontend's `app/accessRules.ts` and
   * the `capabilities` field the admin rail derives from them.
   */
  capabilities: readonly StaffRoleId[];
}

/**
 * Who hears about each queue.
 *
 * This is a MIRROR of an access map that already exists on the frontend: the
 * route rules in `app/accessRules.ts`, which decide what a staff member can
 * open, and since R3-18 also what the admin rail offers. Keep the two in step;
 * `features/notifications/api/adminQueueRoutes.test.ts` checks the tier half.
 * A mirror that has drifted pages the wrong people, which is the shape
 * `scripts/publicPaths.mjs` drifted in eleven ways before it was caught.
 */
export const ADMIN_QUEUE_REGISTRY: Record<AdminQueueKey, AdminQueueMeta> = {
  [AdminQueueKey.InviteRequests]: {
    route: '/admin/join-requests',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.Appeals]: {
    route: '/admin/moderation',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.BanRatifications]: {
    route: '/admin/moderation',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.Verification]: {
    route: '/admin/verifications',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.Dsar]: {
    route: '/admin/dsar',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.HousingListings]: {
    route: '/admin/housing-listings',
    tier: UserRole.Moderator,
    capabilities: ['housing_moderator'],
  },
  [AdminQueueKey.HousingGroupListings]: {
    route: '/admin/housing-group-listings',
    tier: UserRole.Moderator,
    capabilities: ['housing_moderator'],
  },
  [AdminQueueKey.LandlordIntroRequests]: {
    route: '/admin/landlords',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.LandlordSuggestions]: {
    route: '/admin/landlords',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.Concerns]: {
    route: '/admin/concerns',
    tier: UserRole.Admin,
    capabilities: [],
  },
  [AdminQueueKey.Intakes]: {
    route: '/admin/intakes',
    tier: UserRole.Admin,
    capabilities: [],
  },
  [AdminQueueKey.LegalRequests]: {
    route: '/admin/legal-requests',
    tier: UserRole.Admin,
    capabilities: [],
  },
  [AdminQueueKey.HousingCoopJoinRequests]: {
    route: '/admin/housing',
    tier: UserRole.Admin,
    capabilities: [],
  },
  [AdminQueueKey.CommunityTagRequests]: {
    // User decisions D8 and D10 (2026-12-04): moderators open this page and are
    // paged about it. `AdminCommunityTagRequestsController` is
    // `@Roles(Moderator, Admin)` plus `@StaffRoles('communities')`.
    route: '/admin/community-tag-requests',
    tier: UserRole.Moderator,
    capabilities: ['communities'],
  },
  [AdminQueueKey.CommunitySpaceRequests]: {
    route: '/admin/community-space-requests',
    tier: UserRole.Admin,
    capabilities: ['communities'],
  },
  [AdminQueueKey.ReadingGroupProposals]: {
    // User decisions D8 and D10 (2026-12-04): moderators open this page and are
    // paged about it. `AdminReadingGroupProposalsController` is
    // `@Roles(Moderator, Admin)` plus `@StaffRoles('communities')`.
    route: '/admin/reading-group-proposals',
    tier: UserRole.Moderator,
    capabilities: ['communities'],
  },
  [AdminQueueKey.SafeSpaceNominations]: {
    // User decisions D8 and D10 (2026-12-04): moderators open this page and are
    // paged about it. `AdminSafeSpaceNominationsController` is
    // `@Roles(Moderator, Admin)` plus `@StaffRoles('directory_moderator')`.
    route: '/admin/safe-spaces',
    tier: UserRole.Moderator,
    capabilities: ['directory_moderator'],
  },
  [AdminQueueKey.SafeSpaceFlags]: {
    // NO capability, and this is load-bearing.
    // `CAPABILITY_ELEVATED_PATTERNS` opens /admin/safe-spaces to a
    // `directory_moderator`, but the flag queue itself is excluded on the
    // backend: it is the only surface that serves a flagger's identity and
    // their free text. A grant holder hears about a nomination and never
    // about a flag.
    //
    // The tier is Moderator since user decisions D8 and D10 (2026-12-04): the
    // flag controller is `@Roles(Moderator, Admin)` with no grant axis, so a
    // moderator reads flags today and is now paged about them too.
    route: '/admin/safe-spaces',
    tier: UserRole.Moderator,
    capabilities: [],
  },
  [AdminQueueKey.ListingSubmissions]: {
    // The three listing queues share one rule. User decisions D8 and D10
    // (2026-12-04): moderators open /admin/listings and are paged about it.
    // `AdminListingsController` is `@Roles(Moderator, Admin)` plus
    // `@StaffRoles('directory_moderator')`, and the queue, claims and
    // edit-suggestion handlers carry no narrower override.
    route: '/admin/listings',
    tier: UserRole.Moderator,
    capabilities: ['directory_moderator'],
  },
  [AdminQueueKey.ListingClaims]: {
    route: '/admin/listings',
    tier: UserRole.Moderator,
    capabilities: ['directory_moderator'],
  },
  [AdminQueueKey.ListingEditSuggestions]: {
    route: '/admin/listings',
    tier: UserRole.Moderator,
    capabilities: ['directory_moderator'],
  },
  [AdminQueueKey.ResourceSuggestions]: {
    route: '/admin/resource-suggestions',
    tier: UserRole.Admin,
    capabilities: ['resource_curator'],
  },
  [AdminQueueKey.MagazineSubmissions]: {
    route: '/admin/magazine-submissions',
    tier: UserRole.Admin,
    capabilities: ['editorial'],
  },
  [AdminQueueKey.WriterApplications]: {
    route: '/admin/writer-applications',
    tier: UserRole.Admin,
    capabilities: ['editorial'],
  },
  [AdminQueueKey.CommissionInterests]: {
    route: '/admin/commission-interests',
    tier: UserRole.Admin,
    capabilities: ['editorial'],
  },
  [AdminQueueKey.PartnerApplications]: {
    route: '/admin/partner-applications',
    tier: UserRole.Admin,
    capabilities: ['partnerships'],
  },
  [AdminQueueKey.ChangemakerNominations]: {
    route: '/admin/changemaker-nominations',
    tier: UserRole.Admin,
    capabilities: ['partnerships'],
  },
  [AdminQueueKey.RoadmapIdeas]: {
    // `AdminRoadmapController` itself is `@Roles(Admin, Moderator)`, but the
    // frontend's `MOD_ACCESSIBLE_ADMIN_PATTERNS` does not list
    // `/admin/roadmap`, so a moderator who followed this deep link would be
    // bounced by the route gate. The registry mirrors what a staff member can
    // actually OPEN, not what the backend controller alone would allow, so
    // the tier here is narrower than the controller's own guard. The
    // `product_manager` grant opens the controller through `RolesOrStaffGuard`
    // and the frontend elevates the path for it, so its holders work this
    // queue too.
    route: '/admin/roadmap',
    tier: UserRole.Admin,
    capabilities: ['product_manager'],
  },
  [AdminQueueKey.GuideReviews]: {
    // User decisions D8 and D10 (2026-12-04): moderators open
    // /admin/resource-guides and are paged about it. `AdminResourcesController`
    // is `@Roles(Moderator, Admin)` plus `@StaffRoles('resource_curator')`, and
    // the route gate admits a plain moderator to this path. Publishing,
    // unpublishing and deleting a guide stay `@Roles(Admin)` per method, but
    // an overdue review is a moderator's to open and answer.
    route: '/admin/resource-guides',
    tier: UserRole.Moderator,
    capabilities: ['resource_curator'],
  },
  [AdminQueueKey.HousingGroupJoinRequests]: {
    // Same reach as the group-listing queue: `AdminHousingGroupsController`
    // answers a moderator, an admin, or a `housing_moderator` grant holder
    // (`HousingModerationGuard`).
    route: '/admin/housing-groups',
    tier: UserRole.Moderator,
    capabilities: ['housing_moderator'],
  },
  [AdminQueueKey.SafetyInquiries]: {
    // Exactly the inquiry inbox's own reach: `InquiriesController` is
    // `@Roles(Admin)` alone and /admin/intakes is admin-only on the frontend,
    // the same row as `Intakes` above.
    route: '/admin/intakes',
    tier: UserRole.Admin,
    capabilities: [],
  },
};

/** Every queue, in declaration order. */
export const ADMIN_QUEUE_KEYS: readonly AdminQueueKey[] =
  Object.values(AdminQueueKey);
