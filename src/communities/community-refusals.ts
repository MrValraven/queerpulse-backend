import {
  fixedRefusal,
  refusalFactory,
  wordedRefusal,
} from '../refusals/refusal-catalog';

/**
 * Every refusal `src/communities` throws through the refusal catalog
 * (`src/refusals/refusal-catalog.ts`): its code, HTTP outcome and English
 * message. The message is the exact text the route sent before it carried a
 * code, so a reader of the wire body sees no change beyond `code`.
 *
 * Add a refusal here, throw it with `communityRefusal(code)`, then rerun
 * `pnpm run refusals:emit-codes` so the frontend's complete maps name a line
 * for it.
 */
export const COMMUNITY_REFUSALS = {
  COMMUNITY_LISTING_NEEDS_OPEN_TIER: fixedRefusal(
    'badRequest',
    'A community can only be publicly listed while its access tier is public or request. Change the tier first, or leave it unlisted.',
  ),
  COMMUNITY_OWNER_REVIEW_OWN_COMMUNITY: fixedRefusal(
    'forbidden',
    'A community owner cannot file an owner review for their own community',
  ),
  COMMUNITY_RESOURCE_SHELF_FULL: wordedRefusal(
    'conflict',
    (values: { maxEntries: number }) =>
      `A community's resource shelf holds at most ${values.maxEntries} entries. Remove one before adding another.`,
  ),
  COMMUNITY_BAR_NO_SECOND_SIGNATORY: fixedRefusal(
    'badRequest',
    'A permanent bar needs a second signature from another owner, co-owner or moderator, and this community has nobody else who could give one. Set an end date instead.',
  ),
  COMMUNITY_RESOURCE_TITLE_REQUIRED: fixedRefusal(
    'badRequest',
    'A resource needs a title',
  ),
  COMMUNITY_BAN_RULE_CONTRADICTION: fixedRefusal(
    'badRequest',
    'A rule to cite and `clearRule` contradict each other. Send one.',
  ),
  COMMUNITY_SPACE_CANNOT_BE_LISTED: fixedRefusal(
    'badRequest',
    'A space cannot be publicly listed',
  ),
  COMMUNITY_SUPPORT_OFFER_ANSWERED: fixedRefusal(
    'badRequest',
    'This offer has already been answered',
  ),
  COMMUNITY_BAN_END_CONTRADICTION: fixedRefusal(
    'badRequest',
    'An end date and `makePermanent` contradict each other. Send one.',
  ),
  COMMUNITY_NOT_FOUND: fixedRefusal('notFound', 'Community not found'),
  COMMUNITY_REF_UNAVAILABLE: fixedRefusal(
    'conflict',
    'Could not allocate a unique community ref',
  ),
  COMMUNITY_INVITATION_NOT_FOUND: fixedRefusal(
    'notFound',
    'Invitation not found',
  ),
  COMMUNITY_JOIN_REQUEST_RESOLVED: fixedRefusal(
    'conflict',
    'Join request already resolved',
  ),
  COMMUNITY_JOIN_REQUEST_NOT_FOUND: fixedRefusal(
    'notFound',
    'Join request not found',
  ),
  COMMUNITY_MEMBER_PROFILE_NOT_FOUND: fixedRefusal(
    'notFound',
    'Member profile not found',
  ),
  COMMUNITY_BAN_NOT_FOUND: fixedRefusal(
    'notFound',
    'No ban found for that member',
  ),
  COMMUNITY_OWNER_REVIEW_NOT_OPEN: fixedRefusal(
    'notFound',
    'No open owner review for this community',
  ),
  COMMUNITY_SPACE_REQUEST_NOT_FOUND: fixedRefusal(
    'notFound',
    'No open space request',
  ),
  COMMUNITY_ANNOUNCEMENT_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only a community owner/mod can post an announcement',
  ),
  COMMUNITY_RESTORE_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only a community owner/mod can restore content a moderator removed',
  ),
  COMMUNITY_REPORTS_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only a community owner/mod can view its reports',
  ),
  COMMUNITY_PIN_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only a moderator can pin a post',
  ),
  COMMUNITY_SPACE_REQUEST_OWNER_LEVEL_ONLY: fixedRefusal(
    'forbidden',
    'Only an owner or co-owner can ask for spaces',
  ),
  COMMUNITY_MOD_ROLE_CHANGE_OWNER_LEVEL_ONLY: fixedRefusal(
    'forbidden',
    "Only an owner or co-owner can change a moderator's role",
  ),
  COMMUNITY_ACCESS_CHANGE_OWNER_LEVEL_ONLY: fixedRefusal(
    'forbidden',
    'Only an owner or co-owner can change who can see or join this community',
  ),
  COMMUNITY_MOD_REMOVAL_OWNER_LEVEL_ONLY: fixedRefusal(
    'forbidden',
    'Only an owner or co-owner can remove a moderator',
  ),
  COMMUNITY_FREEZE_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only an owner or mod can freeze a community',
  ),
  COMMUNITY_UNFREEZE_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only an owner or mod can unfreeze a community',
  ),
  COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED: fixedRefusal(
    'forbidden',
    'Only roster members can do that',
  ),
  COMMUNITY_POST_AUTHOR_ONLY: fixedRefusal(
    'forbidden',
    'Only the author can do that',
  ),
  COMMUNITY_POST_EDIT_AUTHOR_ONLY: fixedRefusal(
    'forbidden',
    'Only the author can edit this post',
  ),
  COMMUNITY_REPLY_EDIT_AUTHOR_ONLY: fixedRefusal(
    'forbidden',
    'Only the author can edit this reply',
  ),
  COMMUNITY_POST_AUTHOR_OR_STAFF_ONLY: fixedRefusal(
    'forbidden',
    'Only the author or a community owner/mod can do that',
  ),
  COMMUNITY_OWNER_LEVEL_REQUIRED: fixedRefusal(
    'forbidden',
    'Only the community owner or a co-owner can do that',
  ),
  COMMUNITY_STAFF_ROLE_REQUIRED: fixedRefusal(
    'forbidden',
    'Only the community owner, a co-owner or a moderator can do that',
  ),
  COMMUNITY_OWNER_REVIEW_WITHDRAW_FORBIDDEN: fixedRefusal(
    'forbidden',
    'Only the member who filed this review, or the community owner, can withdraw it',
  ),
  COMMUNITY_CO_OWNER_APPOINT_OWNER_ONLY: fixedRefusal(
    'forbidden',
    'Only the owner can appoint a co-owner',
  ),
  COMMUNITY_CO_OWNER_ROLE_CHANGE_OWNER_ONLY: fixedRefusal(
    'forbidden',
    "Only the owner can change a co-owner's role",
  ),
  COMMUNITY_OWNER_ONLY: fixedRefusal('forbidden', 'Only the owner can do that'),
  COMMUNITY_CO_OWNER_REMOVAL_OWNER_ONLY: fixedRefusal(
    'forbidden',
    'Only the owner can remove a co-owner',
  ),
  COMMUNITY_POST_NOT_FOUND: fixedRefusal('notFound', 'Post not found'),
  COMMUNITY_REPLY_NOT_FOUND: fixedRefusal('notFound', 'Reply not found'),
  COMMUNITY_RESOURCE_NOT_FOUND: fixedRefusal('notFound', 'Resource not found'),
  COMMUNITY_ROSTER_PRIVATE: fixedRefusal(
    'forbidden',
    'Roster is private to members',
  ),
  COMMUNITY_BAR_DECIDED_MEANWHILE: fixedRefusal(
    'conflict',
    'Someone else decided this bar while you were looking at it.',
  ),
  COMMUNITY_SUPPORT_OFFER_NOT_FOUND: fixedRefusal(
    'notFound',
    'Support offer not found',
  ),
  COMMUNITY_BAR_ALREADY_DECIDED: fixedRefusal(
    'conflict',
    'That bar has already been decided, or it has lapsed to 30 days.',
  ),
  COMMUNITY_BAR_ALREADY_LIFTED: fixedRefusal(
    'conflict',
    'That bar has already been lifted, so there is nothing left to confirm.',
  ),
  COMMUNITY_BAR_NOT_PENDING: fixedRefusal(
    'notFound',
    'That bar is not waiting on anyone.',
  ),
  COMMUNITY_BAN_RULE_STALE: fixedRefusal(
    'badRequest',
    "That rule is outside this community's current rules",
  ),
  COMMUNITY_RESOURCE_ORDER_INCOMPLETE: fixedRefusal(
    'badRequest',
    "The order must list every resource on this community's shelf exactly once",
  ),
  COMMUNITY_OWNER_NOT_REMOVABLE: fixedRefusal(
    'badRequest',
    'The owner cannot be removed',
  ),
  COMMUNITY_OWNER_HOUSE_ACCOUNT: fixedRefusal(
    'badRequest',
    'Ownership cannot be transferred to the house account',
  ),
  COMMUNITY_CO_OWNER_NOT_MODERATOR: fixedRefusal(
    'badRequest',
    'That member is a co-owner. A co-owner is not removed from the moderator list here.',
  ),
  COMMUNITY_OWNER_ROLE_FIXED: fixedRefusal(
    'badRequest',
    "The owner's role cannot be changed",
  ),
  COMMUNITY_RESOURCE_LISTED_TWICE: fixedRefusal(
    'badRequest',
    'The same resource was listed more than once',
  ),
  COMMUNITY_OWNER_REVIEW_ALREADY_OPEN: fixedRefusal(
    'conflict',
    'This community already has an open owner review',
  ),
  COMMUNITY_ARCHIVED: fixedRefusal(
    'conflict',
    'This community has been archived. It is read-only.',
  ),
  COMMUNITY_TAKEN_DOWN: fixedRefusal(
    'forbidden',
    'This community was taken down by the QueerPulse moderators. Nobody can act in its name while it is down.',
  ),
  COMMUNITY_FROZEN_NO_APPROVALS: fixedRefusal(
    'conflict',
    'This community is frozen. Join requests can be approved once it is unfrozen.',
  ),
  COMMUNITY_CO_OWNER_ALREADY_STAFF: fixedRefusal(
    'badRequest',
    'A co-owner already holds a staff seat in this community, so it cannot be changed to moderator here.',
  ),
  COMMUNITY_UNDER_REVIEW_FROZEN: fixedRefusal(
    'forbidden',
    'This community is frozen while moderators review recent reports',
  ),
  COMMUNITY_VOUCH_REQUIRED: fixedRefusal(
    'unprocessable',
    'This community requires a vouch from a current member before this applicant can be admitted',
  ),
  COMMUNITY_FROZEN_BY_MODERATION: fixedRefusal(
    'conflict',
    'This community was frozen by moderation. It can be unfrozen once its open reports have been resolved.',
  ),
  COMMUNITY_FEATURE_UNAVAILABLE: fixedRefusal(
    'notFound',
    'This feature is not available yet.',
  ),
  COMMUNITY_INVITATION_ANSWERED: fixedRefusal(
    'conflict',
    'This invitation has already been answered',
  ),
  COMMUNITY_INVITATION_NOT_YOURS: fixedRefusal(
    'forbidden',
    'This invitation is not addressed to you',
  ),
  COMMUNITY_PARENT_PAUSED: fixedRefusal(
    'conflict',
    'This space is paused because its parent community is paused',
  ),
  COMMUNITY_ALREADY_MEMBER: fixedRefusal(
    'conflict',
    'You are already a member of this community.',
  ),
  COMMUNITY_BAR_SELF_CONFIRM: fixedRefusal(
    'forbidden',
    'You asked for this bar, so you cannot be the one who confirms it. It needs a second pair of eyes.',
  ),
  COMMUNITY_OWNER_REVIEW_DAILY_LIMIT: fixedRefusal(
    'tooManyRequests',
    'You can file one owner review a day. Please try again tomorrow.',
  ),
  COMMUNITY_OWN_ROLE_FIXED: fixedRefusal(
    'forbidden',
    'You cannot change your own role',
  ),
  COMMUNITY_BAR_ALREADY_PERMANENT: fixedRefusal(
    'badRequest',
    'That bar is already permanent.',
  ),
  COMMUNITY_BAN_NOTHING_TO_CHANGE: fixedRefusal(
    'badRequest',
    'Nothing to change',
  ),
  COMMUNITY_ADMIN_MODERATOR_SELF_APPOINT: fixedRefusal(
    'forbidden',
    'Someone else has to appoint you as a moderator of this community',
  ),
  COMMUNITY_ADMIN_FOUNDER_ALREADY_MODERATOR: fixedRefusal(
    'badRequest',
    'The founder is already this community’s moderator.',
  ),
  COMMUNITY_ADMIN_FOUNDER_NOT_REMOVABLE_AS_MODERATOR: fixedRefusal(
    'badRequest',
    'The founder cannot be removed as a moderator.',
  ),
  COMMUNITY_ADMIN_MEMBER_NOT_MODERATOR: fixedRefusal(
    'badRequest',
    'That member is not a moderator.',
  ),
  COMMUNITY_ADMIN_SPACE_REQUEST_NOT_FOUND: fixedRefusal(
    'notFound',
    'Space request not found',
  ),
  COMMUNITY_ADMIN_TAG_REQUEST_NOT_FOUND: fixedRefusal(
    'notFound',
    'Tag request not found',
  ),
  COMMUNITY_SUPPORT_OFFER_ALREADY_WAITING: fixedRefusal(
    'conflict',
    'This community already has an offer of support waiting for an answer',
  ),
};

export type CommunityRefusalCode = keyof typeof COMMUNITY_REFUSALS;

/** The exception for one of this domain's refusals, ready to throw. */
export const communityRefusal = refusalFactory(COMMUNITY_REFUSALS);
