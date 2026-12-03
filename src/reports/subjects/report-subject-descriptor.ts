import type { ReasonCode } from '../reason-catalogue';

/**
 * Everything the reporting and moderation loop needs to know about ONE report
 * subject type, in one place.
 *
 * `REPORT_SUBJECTS` (`./report-subjects.ts`) holds one descriptor per
 * `ReportSubjectType` member in a complete `Record`, so a subject type added to
 * the taxonomy does not compile until it has an entry, and that entry has no
 * default for any field. In particular every new subject must choose its
 * `takedown` answer: either a read path that honours `content_moderation`, or
 * a named refusal with its reason.
 */

/** Which column a lookup's `$1` array is matched against. */
export type SubjectKey = 'uuid' | 'slug';

/** How a lookup's raw excerpt is turned into plain text before it is cut.
 *  `markdown_lite` strips a community post or reply's markdown-lite marks. */
export type ExcerptShape = 'plain' | 'markdown_lite';

/** One read-only statement that resolves subject ids of one table. */
export interface SubjectLookup {
  readonly statement: string;
  readonly keyedBy: SubjectKey;
  readonly excerptShape: ExcerptShape;
}

/** A lookup keyed by a `uuid` column; non-uuid subject ids are dropped
 *  before the statement runs. */
export function byUuid(
  statement: string,
  excerptShape: ExcerptShape = 'plain',
): SubjectLookup {
  return { statement, keyedBy: 'uuid', excerptShape };
}

/** A lookup keyed by a `varchar` slug column, which accepts any string. */
export function bySlug(statement: string): SubjectLookup {
  return { statement, keyedBy: 'slug', excerptShape: 'plain' };
}

/** Why a `hide_content` / `remove_content` cannot land on a subject. */
export type TakedownRefusal =
  | 'nothing_to_hide'
  | 'moderated_one_message_at_a_time'
  | 'moderated_through_owning_entity'
  | 'dedicated_admin_route'
  | 'moderated_in_room_and_on_account';

/** Whether a generic content takedown on this subject is honoured, and by
 *  which read path, or why it is refused. */
export type ContentTakedown =
  | { readonly isSupported: true; readonly honouredBy: string }
  | {
      readonly isSupported: false;
      readonly refusal: TakedownRefusal;
      readonly why: string;
    };

/** Where `report-notifications.listener.ts` finds the reported member: the
 *  person the report is about, or the author of the reported content, who is
 *  left out of every staff page about it (OT-06). */
export type ReportedMemberSource =
  | 'none'
  | 'community_or_forum_post_author'
  | 'community_or_forum_reply_author'
  | 'event_photo_uploader'
  | 'member_by_slug_or_user_id'
  | 'conversation_owner'
  | 'community_gift_sender'
  | 'review_author'
  | 'listing_owner_by_slug'
  | 'housing_listing_owner_by_slug'
  | 'group_listing_poster'
  | 'studio_release_owners'
  | 'persona_post_author'
  | 'magazine_comment_author';

/** Where `report-notifications.listener.ts` finds the reported business's
 *  staff. */
export type BusinessStaffSource =
  | 'none'
  | 'identity_staff'
  | 'listing_staff_by_slug'
  | 'company_staff_by_slug'
  | 'subprofile_staff_by_uuid_or_slug';

/** Where `report-notifications.listener.ts` finds the community a report
 *  belongs to. */
export type FanOutCommunitySource =
  'none' | 'community_post' | 'community_reply' | 'event_photo_gathering';

/** Who hears about a filed report, read by `report-notifications.listener.ts`. */
export interface ReportFanOut {
  readonly reportedMember: ReportedMemberSource;
  readonly businessStaff: BusinessStaffSource;
  readonly community: FanOutCommunitySource;
}

export interface ReportSubjectDescriptor {
  /** The reason codes offered, in offered order (the frontend contract order). */
  readonly reasons: readonly ReasonCode[];
  /** Weakest first: a LATER lookup wins a merge. Empty means there is nothing
   *  to resolve. */
  readonly lookups: readonly SubjectLookup[];
  /** Required, with no default anywhere. */
  readonly takedown: ContentTakedown;
  /** Required, read by `report-notifications.listener.ts`. */
  readonly fanOut: ReportFanOut;
  /** The prose-only safety form may file it under `unlinked:<uuid>`. */
  readonly isUnlinkedFilingAllowed: boolean;
  /** A copyright report is refused and routed to the claim form. */
  readonly isCopyrightRoutedToClaimForm: boolean;
}
