import { toVisibleAvatarUrl } from '../common/member-ref';
import { CommunityKind } from '../communities/entities/community.entity';
import { Profile } from '../users/entities/profile.entity';
import { Notification, NotificationType } from './entities/notification.entity';
import {
  NOTIFICATION_KIND_VALUES,
  notificationKindSpec,
} from './kinds/notification-kinds';

/**
 * The member whose action triggered a notification, resolved for display so the
 * bell can name and link to them (and show their avatar) instead of an
 * anonymous "someone …". `null` for system notifications (waitlist/promotion)
 * and for any row whose actor can no longer be resolved.
 */
export interface NotificationActor {
  slug: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
}

/**
 * A notification as served to the client: the stored row plus the resolved
 * `actor`. Mirrors the entity 1:1 (there is no global serializer — every
 * endpoint hand-maps, see the API-response-mapping notes) and only adds `actor`.
 */
export interface NotificationResponse {
  id: string;
  userId: string;
  type: NotificationType;
  payload: Record<string, unknown>;
  read: boolean;
  createdAt: Date;
  actor: NotificationActor | null;
  /**
   * How many FURTHER members did the same thing to the same subject after this
   * row was written, so the client can render "Ana and 39 others replied" from
   * one row. `0` on an ordinary row. `actor` is always the most recent of them,
   * which is why the copy names them and counts the rest.
   */
  otherActorCount: number;
  /**
   * `true` once the member cleared this row from the bell dropdown
   * (`POST /notifications/:id/hide`). The dropdown leaves such a row out and
   * the /notifications page still lists it. Derived from the row's
   * `hiddenFromBellAt`, so the timestamp itself stays on the server.
   */
  isHiddenFromBell: boolean;
}

/**
 * Per-type payload key holding the acting member's user id: each kind's
 * `actorKey` in the kind spec (`src/notifications/kinds/`), where the reason
 * for every entry is written beside it. `NotificationsListener` writes the
 * key, `NotificationsService.create` filters blocks on it, and this module
 * resolves the actor for display.
 *
 * A kind with no actor key simply yields `actor: null`, never an error, so
 * the enrichment degrades gracefully. The actor id in `payload` stays the
 * source of truth: name/slug/avatar are resolved fresh on every read, so a
 * renamed member or a new avatar is never stale and a changed slug never
 * links to a dead profile.
 *
 * Exported for PRD-403: `visibleThroughActorBlocks` reads the same key per
 * type to hide a row whose actor is blocked either way at read time.
 */
export const ACTOR_PAYLOAD_KEY: Readonly<
  Partial<Record<NotificationType, string>>
> = Object.fromEntries(
  NOTIFICATION_KIND_VALUES.flatMap((type) => {
    const actorKey = notificationKindSpec(type).actorKey;
    return actorKey === null ? [] : [[type, actorKey]];
  }),
);

/** The acting member's user id for a notification, or `null` when its type
 *  carries no actor (or the payload is missing the expected id). */
export function actorIdOf(notification: Notification): string | null {
  const key = ACTOR_PAYLOAD_KEY[notification.type];
  if (!key) return null;
  const value = notification.payload?.[key];
  return typeof value === 'string' ? value : null;
}

/**
 * Routing + branch keys the client reads on almost every notification type:
 * `sourceHrefFromPayload` (frontend) reads `source` then one slug field to
 * build the deep-link. A type's own allowlist entry is UNIONED with these, and
 * a type with no entry forwards ONLY these — so a newly-added notification
 * type is safe-by-default (structural keys only) until someone lists the
 * display fields its copy needs.
 */
const COMMON_PAYLOAD_KEYS: readonly string[] = [
  'source',
  'threadSlug',
  'communitySlug',
  'postId',
  'eventSlug',
  'inviteId',
  'jobSlug',
  'listingSlug',
];

/**
 * The client-safe projection of a notification's opaque `payload` jsonb: the
 * kind's `clientPayloadKeys` (the exact keys its copy tokens and deep link
 * read, listed on its kind spec entry) plus `COMMON_PAYLOAD_KEYS`, only the
 * ones actually present.
 *
 * This is the M6 fix: the notification `payload` is opaque jsonb written by
 * many listeners, and forwarding it verbatim (as `toNotificationResponse` once
 * did) shipped whatever any writer put there straight to the client. That is
 * what let a community post/reply `excerpt` (up to 140 chars of gated-space
 * body) reach a mention recipient (finding H3). Content-bearing keys
 * (`excerpt`, `body`, `text`, `message`, ...) appear in no kind's list, so
 * they are dropped at this boundary for every type. The one deliberate
 * exception is `persona_post`, whose `excerpt` is public post text the wire
 * contract mandates, already cut to 80 characters. Raw acting-member user ids
 * are likewise not forwarded: the actor is resolved into `actor` separately.
 *
 * A kind's `ownerOnlyClientPayloadKeys` (the Studio claim decision's track
 * and release ids) are forwarded only on a row whose `recipientRole` is
 * `owner`, since one type reaches both the claimant and the owners. Shared
 * by the HTTP response mapper and the socket relay so both go through the
 * same projection.
 */
export function toClientPayload(
  notification: Notification,
): Record<string, unknown> {
  const payload = notification.payload ?? {};
  const spec = notificationKindSpec(notification.type);
  const allowedKeys = new Set<string>([
    ...COMMON_PAYLOAD_KEYS,
    ...(spec?.clientPayloadKeys ?? []),
  ]);
  const isOwnerRow = payload.recipientRole === 'owner';
  const ownerOnlyKeys = new Set<string>(spec?.ownerOnlyClientPayloadKeys ?? []);
  const projected: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (!isOwnerRow && ownerOnlyKeys.has(key)) {
      continue;
    }
    if (payload[key] !== undefined) {
      projected[key] = payload[key];
    }
  }
  return projected;
}

/**
 * The community slug a notification names, or `null` when its payload holds
 * none (or an empty or non-string value). The list read resolves the kind of
 * every slug on a page with one lookup.
 */
export function communitySlugOf(notification: Notification): string | null {
  const communitySlug = notification.payload?.communitySlug;
  return typeof communitySlug === 'string' && communitySlug.length > 0
    ? communitySlug
    : null;
}

/**
 * The slug of the event an `event_reminder` row is about, or `null` for any
 * other type or a payload with no usable `eventSlug`. Only reminder rows
 * resolve a cover photo (see `toNotificationResponse`), so the list read
 * collects slugs through this and loads no event for any other row.
 */
export function eventReminderSlugOf(notification: Notification): string | null {
  if (notification.type !== NotificationType.EventReminder) {
    return null;
  }
  const eventSlug = notification.payload?.eventSlug;
  return typeof eventSlug === 'string' && eventSlug.length > 0
    ? eventSlug
    : null;
}

/**
 * `communityKind` is resolved at read time and handed in. It stays out of
 * `COMMON_PAYLOAD_KEYS`, so a value stored in the payload is never forwarded,
 * and it is added only beside a `communitySlug` the payload projection kept.
 *
 * `eventCoverUrl` follows the same rule: the event reminder tile shows the
 * event's cover photo, and the caller resolves it at read time from the
 * event's current row, so a cover the host changed and a reminder written
 * before this field existed both show the current photo. It is in no
 * allowlist, so a value stored in a payload is never forwarded, and it is
 * added to `event_reminder` rows only. The recipient holds an RSVP to the
 * event and already sees this cover on the event page the row opens, so the
 * photo discloses nothing new to them.
 */
export function toNotificationResponse(
  notification: Notification,
  actorProfile: Profile | undefined,
  communityKind?: CommunityKind,
  eventCoverUrl?: string,
): NotificationResponse {
  // PRD-423: a mention written inside a Go together chat names the mentioner
  // the way the chat does, by first name alone, and with an empty `slug` the
  // bell links to no profile. `MessagesService` writes the server-side
  // `isGoTogetherChat` payload key, which the client allowlist leaves out.
  const isGoTogetherChatMention =
    notification.type === NotificationType.Mention &&
    notification.payload?.isGoTogetherChat === true;
  const clientPayload = toClientPayload(notification);
  if (
    communityKind !== undefined &&
    clientPayload.communitySlug !== undefined
  ) {
    clientPayload.communityKind = communityKind;
  }
  if (
    eventCoverUrl !== undefined &&
    notification.type === NotificationType.EventReminder
  ) {
    clientPayload.eventCoverUrl = eventCoverUrl;
  }
  return {
    id: notification.id,
    userId: notification.userId,
    type: notification.type,
    payload: clientPayload,
    read: notification.read,
    createdAt: notification.createdAt,
    otherActorCount: notification.otherActorCount ?? 0,
    // A row inserted in this process carries no value in memory, which reads
    // as "shows in the bell", the column's state for every new row.
    isHiddenFromBell: Boolean(notification.hiddenFromBellAt),
    actor: actorProfile
      ? {
          slug: isGoTogetherChatMention ? '' : actorProfile.slug,
          firstName: isGoTogetherChatMention
            ? actorProfile.firstName.trim()
            : actorProfile.firstName,
          lastName: isGoTogetherChatMention ? '' : actorProfile.lastName,
          // ENG-412: an actor who hid their photo shows no avatar on the bell,
          // the same `photoVisible` gate every profile surface applies
          // (`ListingsService`'s asker summary is the house pattern). Name
          // and profile link stay. PRD-423: a Go together chat mention shows
          // none either, since the stored URL names the member's account.
          avatarUrl: isGoTogetherChatMention
            ? null
            : toVisibleAvatarUrl(actorProfile),
        }
      : null,
  };
}
