import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import * as Sentry from '@sentry/node';
import { In, MoreThan, Repository } from 'typeorm';
// TypeORM's update mapped type rejects a plain `Record<string, unknown>` for a
// jsonb column: it has no index signature the type can recurse into (the same
// snag documented in `community-governance-log.service.ts`). The two bundle
// writes below need `update`/`set` rather than `save`, because they bump a
// `@CreateDateColumn` and increment a counter in SQL, so the patch object is
// asserted to this type instead of being reshaped.
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import {
  CommunityMember,
  CommunityNotificationLevel,
} from '../communities/entities/community-member.entity';
import { CommunityKindLookupService } from '../communities/community-kind-lookup.service';
import {
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import { BlockFilterService } from '../social/block-filter.service';
import { Mute } from '../social/entities/mute.entity';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { isForeignKeyViolation } from '../common/db-errors';
import { toImageUrlByReference } from '../common/image-url';
import { Event } from '../events/entities/event.entity';
import { eventCoverPhotoReference } from '../storage/public-media-reference';
import { Notification, NotificationType } from './entities/notification.entity';
import { visibleThroughMailboxSeatRules } from './notification-mailbox-block';
import { visibleThroughActorBlocks } from './notification-actor-block';
import { NotificationPreferencesService } from './notification-preferences.service';
import {
  NOTIFICATION_BUNDLE_WINDOW_MS,
  bundleKeyFor,
} from './notification-bundling';
import {
  NOTIFICATION_BATCH_CREATED,
  NOTIFICATION_CREATED,
  NOTIFICATION_STATE_CHANGED,
  NotificationBatchCreatedEvent,
  NotificationCreatedEvent,
  NotificationStateChangedEvent,
} from './notification.events';
import {
  NotificationResponse,
  actorIdOf,
  communitySlugOf,
  eventReminderSlugOf,
  toNotificationResponse,
} from './notification-response';
import { PAGE_SIZE, Paginated, normalizePage } from '../common/pagination';

/**
 * Which per-community levels still want each community-chatter type. A type
 * absent from this table is NEVER gated on a community level: see
 * `NotificationsService.communityGatedRecipients` for why that has to be a
 * whitelist.
 */
const COMMUNITY_LEVELS_WANTING: Partial<
  Record<NotificationType, readonly CommunityNotificationLevel[]>
> = {
  [NotificationType.CommunityNewPost]: [CommunityNotificationLevel.All],
  [NotificationType.CommunityResourceAdded]: [CommunityNotificationLevel.All],
  [NotificationType.CommunityReply]: [CommunityNotificationLevel.All],
  [NotificationType.CommunityAnnouncement]: [
    CommunityNotificationLevel.All,
    CommunityNotificationLevel.Announcements,
  ],
  // A badge earned and a gift received want every level but `muted`.
  [NotificationType.CommunityBadgeEarned]: [
    CommunityNotificationLevel.All,
    CommunityNotificationLevel.Announcements,
    CommunityNotificationLevel.Mentions,
  ],
  [NotificationType.CommunityGiftReceived]: [
    CommunityNotificationLevel.All,
    CommunityNotificationLevel.Announcements,
    CommunityNotificationLevel.Mentions,
  ],
};

/**
 * The foreign key `notifications.user_id` carries to `users(id)` (see
 * `AddNotifications1782692000000`). Named here so the fan-out's recovery path
 * can tell "one recipient id no longer names a user" apart from any other
 * referential failure, which it has no business swallowing.
 */
const NOTIFICATIONS_USER_FK = 'FK_notifications_user_id';

/**
 * The payload flag a write sets when its actor is hidden on purpose: a reply
 * the author of an anonymous thread writes inside it (SEC-05,
 * `ForumPostsService.reply`). The payload names no actor then, and the
 * write-time block and mute gate is skipped too, since a recipient's block or
 * mute of that member suppressing the row would confirm who the hidden
 * author is (coordinator ruling, the SEC-02 class).
 */
export const MASKED_ACTOR_PAYLOAD_KEY = 'isActorMasked';

/** The actor the write-time gate and the batch event use: none for a
 *  payload flagged `MASKED_ACTOR_PAYLOAD_KEY`, the caller's otherwise. */
function gatedActorId(
  payload: Record<string, unknown>,
  callerActorId: string | undefined,
): string | undefined {
  return payload[MASKED_ACTOR_PAYLOAD_KEY] === true ? undefined : callerActorId;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notifications: Repository<Notification>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(Mute)
    private readonly mutes: Repository<Mute>,
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
    private readonly eventEmitter: EventEmitter2,
    private readonly blockFilter: BlockFilterService,
    private readonly notificationPreferences: NotificationPreferencesService,
    private readonly communityKinds: CommunityKindLookupService,
    // Read-only, for the event reminder tile's cover photo (`eventCoversFor`).
    @InjectRepository(Event)
    private readonly events: Repository<Event>,
  ) {}

  /**
   * Creates a notification for `userId`, unless `actorId` (the member whose
   * action triggered it) is hidden from the recipient — blocked in either
   * direction, or muted by the recipient. Returns `null` when suppressed.
   *
   * PRIMARY ENFORCEMENT POINT: write time. Three reasons the write is where
   * a block has to bite first:
   *  1. `announce()` pushes every persisted notification straight to the
   *     recipient's live sockets (`notification:new`, via the chat gateway).
   *     A read-time filter in `list()` could never unring that bell — the
   *     blocked member's name would still pop up in real time. Suppressing the
   *     write suppresses the push too, because the push hangs off the write.
   *  2. The actor is buried in `payload` under a per-type key
   *     (`fromUserId` / `byUserId` / `voucherId` / `senderId` / `inviterId`),
   *     so a read-time filter would have to reverse-engineer JSON by
   *     `NotificationType` and silently miss any type added later. At write
   *     time each caller already holds the actor id as a typed value.
   *  3. `unreadCount()` is a separate query from `list()`; filtering at read
   *     time means keeping two independent filters in sync or shipping a badge
   *     count that never matches the list below it.
   *
   * PRD-403 adds the read-time half for rows written BEFORE a block. Every
   * read of the member's own rows (`list`, `unreadCount`, `markAllRead` and
   * the mentions inbox) composes `visibleThroughActorBlocks`, which leaves
   * out a row whose actor (`ACTOR_PAYLOAD_KEY`, the key `actorIdOf` reads) is
   * blocked either way with the reader. Point 2 above is met by reading the
   * one `ACTOR_PAYLOAD_KEY` table the display already uses, so a new type
   * that names its actor on the bell is filtered with no further change; a
   * type that hands its actor only to this write-time gate (a persona update,
   * an anonymous vouch) keeps only this gate. Point 3 is met by putting that
   * one condition on every one of those queries, so the badge counts exactly
   * the rows the list shows. The write-time gate stays, for point 1: a row
   * that is never written is never pushed live. Rows are hidden only while
   * the block stands, so unblocking brings them back, and a row whose type
   * names no actor key is never hidden this way.
   *
   * Task 13g adds one read-time rule on top, for a different reason: a row
   * that names a business mailbox thread carries a copy of that thread's
   * content, and the block rule removes a blocked staff member's own access
   * to the thread. Every read of these rows (`list`, `unreadCount`, the
   * mentions inbox and the data export) composes
   * `visibleThroughMailboxSeatRules`, keyed on `payload.conversationId`, so
   * the list and the badge share one filter and a lifted block shows the row
   * again. Task 14a: the same filter hides the rows of a business the
   * member has left, until they are seated there again.
   */
  async create(
    userId: string,
    type: NotificationType,
    payload: Record<string, unknown> = {},
    callerActorId?: string,
  ): Promise<Notification | null> {
    const actorId = gatedActorId(payload, callerActorId);
    if (actorId && (await this.isHiddenFrom(userId, actorId))) {
      return null;
    }
    // Per-type preference gate (after block/mute, which is a safety control the
    // member can't override). A recipient who turned this category off gets no
    // row — and so no live `notification:new` push, since that hangs off the
    // write, exactly like the block gate above.
    if (!(await this.notificationPreferences.isInAppEnabled(userId, type))) {
      return null;
    }
    // Per-community volume, on top of the platform-wide category gate above: a
    // member who set this community to "announcements only" or muted it gets no
    // row for its ordinary chatter. Governance and safety types are never gated
    // this way — see `communityGatedRecipients`.
    const [stillWanted] = await this.communityGatedRecipients(
      [userId],
      type,
      payload,
    );
    if (!stillWanted) {
      return null;
    }
    // Collapse onto an existing unread row for the same subject when there is
    // one, so forty replies to one thread stay one row (see
    // `notification-bundling.ts`).
    const bundled = await this.absorbIntoBundle(userId, type, payload);
    if (bundled) {
      this.announce(bundled);
      this.announceBatch([userId], type, payload, actorId ?? null, bundled);
      return bundled;
    }
    const saved = await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        payload,
        bundleKey: bundleKeyFor(type, payload),
      }),
    );
    this.announce(saved);
    this.announceBatch([userId], type, payload, actorId ?? null, saved);
    return saved;
  }

  /**
   * Fan-out sibling of `create`, with the same write-time actor filter
   * applied per recipient (a block/mute is one recipient's relationship, so
   * it must never suppress the notification for everybody else).
   *
   * Returns the `userId`s a row was actually saved for (post block/mute
   * filter) — callers that fire a *second*, different notification off the
   * same event (e.g. forum reply-to-parent-author, alongside this reply's
   * `@mention` fan-out) can check this set first and skip a recipient who
   * already got one, instead of double-notifying/double-pushing them.
   */
  async createForRecipients(
    userIds: string[],
    type: NotificationType,
    payload: Record<string, unknown> = {},
    callerActorId?: string,
  ): Promise<string[]> {
    const actorId = gatedActorId(payload, callerActorId);
    const visible = actorId
      ? await this.visibleRecipients(userIds, actorId)
      : userIds;
    // Drop recipients who turned this category off (batched, one query). The
    // block/mute filter above is a safety control; this is the member's own
    // preference — both narrow the same fan-out before any row is written.
    const categoryEnabled =
      await this.notificationPreferences.recipientsInAppEnabled(visible, type);
    // Per-community volume, batched across the whole fan-out (one extra query
    // for the community, one for the roster levels, regardless of recipient
    // count).
    const recipients = await this.communityGatedRecipients(
      categoryEnabled,
      type,
      payload,
    );
    if (!recipients.length) {
      return [];
    }
    // Recipients who already hold an unread row for this subject absorb the
    // event instead of gaining a second row. Two queries for the whole batch:
    // one to find those rows, one to bump them.
    const absorbed = await this.absorbIntoBundlesForRecipients(
      recipients,
      type,
      payload,
    );
    const freshRecipients = recipients.filter(
      (userId) => !absorbed.has(userId),
    );
    const bundleKey = bundleKeyFor(type, payload);
    const inserted = freshRecipients.length
      ? await this.insertFanOutRows(freshRecipients, type, payload, bundleKey)
      : [];
    const saved = [...absorbed.values(), ...inserted];
    for (const notification of saved) {
      this.announce(notification);
    }
    // One batch announcement for the whole write, alongside the per-row
    // `announce()` loop above — see `NOTIFICATION_BATCH_CREATED`'s docstring
    // for why these are two different events with two different listeners.
    // `saved[0]` is the batch's shared representative row. `saved` is normally
    // as long as `recipients` (every recipient either absorbed or gained a
    // row), but the fan-out's dangling-recipient recovery can drop one, so the
    // announcement carries the ids that ACTUALLY hold a row rather than the
    // requested list, and the empty case is guarded rather than assumed away.
    const savedUserIds = saved.map((notification) => notification.userId);
    const [representative] = saved;
    if (representative) {
      this.announceBatch(
        savedUserIds,
        type,
        payload,
        actorId ?? null,
        representative,
      );
    }
    return savedUserIds;
  }

  /**
   * The fan-out's INSERT, made survivable.
   *
   * `save([...])` is ONE multi-row statement in one transaction, so a single
   * row Postgres refuses rolls back every other row with it: one recipient id
   * that no longer names a user cost every other matching member their
   * notification, silently and repeatedly (the caller only ever saw a rejected
   * promise). That is not hypothetical. `notifications.user_id` carries a real
   * foreign key to `users(id)`, and at least one recipient source
   * (`housing_saved_searches.member_id`) has historically had no foreign key of
   * its own, so an erased account could leave a dangling id behind that matched
   * every new listing forever.
   *
   * Recovery runs ONLY for a foreign-key violation on that one constraint, and
   * only after the batch has already failed:
   *  - one query resolves which of the recipient ids still name a user,
   *  - the batch is retried with just those.
   * So the happy path costs nothing (no pre-flight existence check on every
   * fan-out on the platform), and the failure path costs two extra round trips
   * for the whole batch rather than one per recipient.
   *
   * Any other failure is rethrown untouched: a deadlock, a dropped connection
   * or a violation on a different constraint is not something a narrower retry
   * fixes, and swallowing it here would hide a real incident.
   */
  private async insertFanOutRows(
    userIds: string[],
    type: NotificationType,
    payload: Record<string, unknown>,
    bundleKey: string | null,
  ): Promise<Notification[]> {
    const buildRows = (recipientIds: string[]): Notification[] =>
      recipientIds.map((userId) =>
        this.notifications.create({ userId, type, payload, bundleKey }),
      );
    try {
      return await this.notifications.save(buildRows(userIds));
    } catch (error) {
      if (!isForeignKeyViolation(error, NOTIFICATIONS_USER_FK)) {
        throw error;
      }
      const existingUsers = await this.users.find({
        where: { id: In(userIds) },
        select: ['id'],
      });
      const existingUserIds = new Set(existingUsers.map((user) => user.id));
      const danglingUserIds = userIds.filter(
        (userId) => !existingUserIds.has(userId),
      );
      // Loud on purpose. This used to be invisible: the batch threw, the
      // caller logged a warning at most, and nobody learned that a stale
      // recipient id was quietly costing everyone else their notification on
      // every single fan-out. Stable message prefix so it is greppable and
      // alertable; the ids name the rows an operator has to go clean up.
      this.logger.error(
        `Notification fan-out hit a dangling recipient: type=${type} dangling=${danglingUserIds.length}/${userIds.length} userIds=${danglingUserIds.join(',')}`,
      );
      if (process.env.SENTRY_DSN) {
        Sentry.captureException(error, {
          tags: { area: 'notifications', reason: 'dangling_recipient' },
          extra: {
            notificationType: type,
            recipientCount: userIds.length,
            danglingUserIds,
          },
        });
      }
      const deliverableUserIds = userIds.filter((userId) =>
        existingUserIds.has(userId),
      );
      if (!deliverableUserIds.length) {
        return [];
      }
      // If this second attempt also fails it is no longer the known,
      // recoverable shape, so it propagates like any other write failure.
      return await this.notifications.save(buildRows(deliverableUserIds));
    }
  }

  async list(
    userId: string,
    opts: { unread?: boolean; page?: number } = {},
  ): Promise<Paginated<NotificationResponse>> {
    const page = normalizePage(opts.page);
    // Task 13g: `visibleThroughMailboxSeatRules` leaves out a row naming a
    // business mailbox thread this member is now blocked out of. Task 14a:
    // or has left along with the business. PRD-403:
    // `visibleThroughActorBlocks` leaves out a row whose actor is blocked
    // either way with this member, for as long as the block stands.
    const where = {
      userId,
      id: visibleThroughActorBlocks(userId),
      ...(opts.unread ? { read: false } : {}),
      payload: visibleThroughMailboxSeatRules(userId),
    };
    // Canonical offset envelope (`{items,total,page,pageSize}`, see
    // `common/pagination.ts`) instead of the old bespoke `{items,page,hasMore}`:
    // `total` is authoritative (the client derives "has a next page" from
    // `page * pageSize < total`) and a `(createdAt DESC, id DESC)` tiebreaker
    // keeps offset paging deterministic so no same-millisecond row is silently
    // skipped or repeated between pages. The count runs alongside the page read.
    const [rows, total] = await Promise.all([
      this.notifications.find({
        where,
        order: { createdAt: 'DESC', id: 'DESC' },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
      this.notifications.count({ where }),
    ]);
    return {
      items: await this.attachActors(rows),
      total,
      page,
      pageSize: PAGE_SIZE,
    };
  }

  /**
   * Resolve each row's acting member into an `actor` (name, slug, avatar) for
   * display. One batched profile query per page, not one per row. Rows with no
   * actor — or whose actor's profile is gone — keep `actor: null` and still
   * render through their generic copy.
   */
  private async attachActors(
    rows: Notification[],
  ): Promise<NotificationResponse[]> {
    const actorIds = [
      ...new Set(rows.map(actorIdOf).filter((id): id is string => id !== null)),
    ];
    // Every community slug on the page resolves to its kind in one lookup;
    // a page that names no community makes no lookup call at all.
    const communitySlugs = [
      ...new Set(
        rows
          .map(communitySlugOf)
          .filter((slug): slug is string => slug !== null),
      ),
    ];
    // Every event a reminder row on the page names resolves to its cover in
    // one query; a page with no reminder makes no event query at all.
    const reminderEventSlugs = [
      ...new Set(
        rows
          .map(eventReminderSlugOf)
          .filter((slug): slug is string => slug !== null),
      ),
    ];
    const [profiles, kindsBySlug, coverUrlsBySlug] = await Promise.all([
      actorIds.length
        ? this.profiles.find({ where: { userId: In(actorIds) } })
        : Promise.resolve([] as Profile[]),
      communitySlugs.length
        ? this.communityKinds.kindsForSlugs(communitySlugs)
        : Promise.resolve(new Map<string, CommunityKind>()),
      reminderEventSlugs.length
        ? this.eventCoversFor(reminderEventSlugs)
        : Promise.resolve(new Map<string, string>()),
    ]);
    const byUserId = new Map(
      profiles.map((profile) => [profile.userId, profile]),
    );
    return rows.map((row) => {
      const actorId = actorIdOf(row);
      const communitySlug = communitySlugOf(row);
      const reminderEventSlug = eventReminderSlugOf(row);
      return toNotificationResponse(
        row,
        actorId ? byUserId.get(actorId) : undefined,
        communitySlug ? kindsBySlug.get(communitySlug) : undefined,
        reminderEventSlug ? coverUrlsBySlug.get(reminderEventSlug) : undefined,
      );
    });
  }

  /**
   * The display URL of each named event's cover photo, keyed by slug, for the
   * event reminder tile. Resolved at read time from the event's current row,
   * the way `communityKind` is, so a cover the host changed and a reminder
   * written before the tile showed covers both get the current photo. The
   * recipient holds an RSVP to the event and already sees this cover on the
   * event page the row opens, so it discloses nothing new to them.
   *
   * SEC-04: a member storage key names whoever uploaded the cover (the host or
   * a co-host), so the URL is rendered by the event's opaque reference, the
   * same `toImageUrlByReference` call every event read makes. An event that is
   * gone, or has no cover, is left out of the map, so its row carries no
   * `eventCoverUrl` key at all.
   */
  private async eventCoversFor(
    eventSlugs: string[],
  ): Promise<Map<string, string>> {
    const events = await this.events.find({
      where: { slug: In(eventSlugs) },
      select: { id: true, slug: true, coverImageUrl: true },
    });
    const coverUrlsBySlug = new Map<string, string>();
    for (const event of events) {
      const coverUrl = toImageUrlByReference(
        event.coverImageUrl,
        eventCoverPhotoReference(event.id),
      );
      if (coverUrl) {
        coverUrlsBySlug.set(event.slug, coverUrl);
      }
    }
    return coverUrlsBySlug;
  }

  unreadCount(userId: string): Promise<number> {
    // Task 13g and PRD-403: the badge counts exactly the rows `list` shows.
    return this.notifications.count({
      where: {
        userId,
        id: visibleThroughActorBlocks(userId),
        read: false,
        payload: visibleThroughMailboxSeatRules(userId),
      },
    });
  }

  async markRead(id: string, userId: string): Promise<{ ok: true }> {
    const result = await this.notifications.update(
      { id, userId },
      { read: true },
    );
    if (!result.affected) {
      throw new NotFoundException('Notification not found');
    }
    this.announceStateChanged(userId);
    return { ok: true };
  }

  /**
   * Marks every unread row of `userId`'s own bell read. Composes the same
   * `visibleThroughMailboxSeatRules` filter `list`/`unreadCount` read
   * through: without it, a row a mailbox block currently hides still gets
   * `read: true` here, so lifting the block later resurfaces a row the
   * member never actually saw, already marked read. PRD-403: the actor
   * block filter is composed for the same reason, so an unblock brings back
   * rows still unread.
   */
  async markAllRead(userId: string): Promise<{ ok: true }> {
    const result = await this.notifications.update(
      {
        userId,
        id: visibleThroughActorBlocks(userId),
        read: false,
        payload: visibleThroughMailboxSeatRules(userId),
      },
      { read: true },
    );
    if ((result.affected ?? 0) > 0) {
      this.announceStateChanged(userId);
    }
    return { ok: true };
  }

  /**
   * PRD-224. Delete one of the member's own rows, for good and on every
   * device: a real DELETE, scoped to `{ id, userId }` so the row has to belong
   * to the caller. A row that is not theirs (or no longer exists) affects
   * nothing and 404s, exactly like `markRead`, so the endpoint can never be
   * used to probe or clear somebody else's notifications.
   *
   * Two callers use it: the X on the /notifications page, once the member
   * confirms the delete, and the inline resolve actions (accepting or
   * declining a connection request and the like), which finish with the row.
   * The X in the bell dropdown calls `hide` instead, which keeps the row on
   * the page.
   *
   * A DELETE rather than a soft `dismissedAt` flag, deliberately. Deletion is
   * already this table's normal end state: `NotificationRetentionService`
   * hard-deletes read rows past the retention window, so nothing downstream
   * treats a notification as a record of account. A soft flag would instead
   * have to be honoured by every read path there is (`list`, `unreadCount`,
   * both bundle-absorb lookups, the mentions inbox and its own count), and any
   * one of them forgetting it would resurrect a row the member had explicitly
   * cleared, which is the single failure this is meant to prevent.
   *
   * Deleting also frees the subject to notify again: a later event on the same
   * thread writes a fresh row rather than being absorbed into a bundle the
   * member has already dismissed.
   */
  async dismiss(id: string, userId: string): Promise<{ ok: true }> {
    const result = await this.notifications.delete({ id, userId });
    if (!result.affected) {
      throw new NotFoundException('Notification not found');
    }
    this.announceStateChanged(userId);
    return { ok: true };
  }

  /**
   * Clear one row from the member's bell dropdown only, on every device. The
   * row stays in the table and on the /notifications page, which lists it
   * with `isHiddenFromBell: true`. Scoped to `{ id, userId }` like `markRead`
   * and `dismiss`, so a row that is not the caller's (or no longer exists)
   * affects nothing and 404s.
   *
   * The same write marks the row read, so the bell's unread badge never counts
   * a row its dropdown has stopped showing. Being read also keeps the row out
   * of both bundle-absorb lookups, which only match unread rows: a later
   * event on the same subject writes a fresh row, and that row shows in the
   * bell. A hidden row then ages out through `NotificationRetentionService`
   * like any other read row.
   *
   * Idempotent. Hiding a row that is already hidden stamps the time again and
   * returns ok, since Postgres counts the matched row as affected.
   */
  async hide(id: string, userId: string): Promise<{ ok: true }> {
    const result = await this.notifications.update(
      { id, userId },
      { read: true, hiddenFromBellAt: new Date() },
    );
    if (!result.affected) {
      throw new NotFoundException('Notification not found');
    }
    this.announceStateChanged(userId);
    return { ok: true };
  }

  /**
   * `true` when `actorId`'s actions must not reach `recipientId`: blocked in
   * either direction (hard severance), or muted by the recipient — mutes are
   * one-way and `BlockFilterService.isMutedBy`'s docstring names "notifications
   * skipped" as exactly what a mute does. A member is never hidden from
   * themself (both helpers short-circuit on equal ids), so self-notifications
   * still go through.
   */
  private async isHiddenFrom(
    recipientId: string,
    actorId: string,
  ): Promise<boolean> {
    const [blocked, muted] = await Promise.all([
      this.blockFilter.isBlockedEitherWay(recipientId, actorId),
      this.blockFilter.isMutedBy(recipientId, actorId),
    ]);
    return blocked || muted;
  }

  /**
   * The fan-out equivalent of `isHiddenFrom`, computed in **two batched
   * queries total** rather than `2 × userIds.length`: one either-way `blocks`
   * lookup (reusing `BlockFilterService.blockedUserIds`) and one directional
   * `mutes` lookup. A recipient is dropped when the actor is blocked either way
   * relative to them, or when they have muted the actor. The actor is never
   * hidden from themself — self-ids are excluded from both lookups, so a
   * self-notification still passes through, exactly as the per-recipient
   * `isHiddenFrom` behaved. Duplicates and ordering in `userIds` are
   * preserved.
   */
  private async visibleRecipients(
    userIds: string[],
    actorId: string,
  ): Promise<string[]> {
    const recipientIdsToCheck = [...new Set(userIds)].filter(
      (recipientId) => recipientId !== actorId,
    );
    const [blockedRecipientIds, mutingRecipientIds] = await Promise.all([
      // Blocked either way relative to the actor — already one batched query.
      this.blockFilter.blockedUserIds(actorId, recipientIdsToCheck),
      this.recipientsMuting(actorId, recipientIdsToCheck),
    ]);
    return userIds.filter(
      (recipientId) =>
        !blockedRecipientIds.has(recipientId) &&
        !mutingRecipientIds.has(recipientId),
    );
  }

  /**
   * The subset of `recipientIds` that have muted `actorId` — rows where the
   * recipient is the muter and the actor the muted. This is the mirror of
   * `BlockFilterService.mutedUserIds` (which finds who the *actor* muted), so
   * that helper cannot serve it; one batched query in the `In(...)` style of
   * `attachActors`.
   */
  private async recipientsMuting(
    actorId: string,
    recipientIds: string[],
  ): Promise<Set<string>> {
    if (!recipientIds.length) {
      return new Set();
    }
    const muteRows = await this.mutes.find({
      where: { muterId: In(recipientIds), mutedId: actorId },
      select: { muterId: true },
    });
    return new Set(muteRows.map((muteRow) => muteRow.muterId));
  }

  // --- Bundling -------------------------------------------------------------

  /**
   * Fold a new event into `userId`'s existing unread row for the same subject,
   * returning the updated row, or `null` when there is nothing to fold into and
   * the caller should insert normally.
   *
   * Written as an explicit `update()` rather than `save()` on the loaded entity
   * because `createdAt` is a `@CreateDateColumn`: TypeORM populates it on insert
   * and leaves it alone on update, so bumping it needs to be stated as a column
   * to SET. The in-memory row is patched to match, since it is what gets
   * announced to the socket and the push listener.
   */
  private async absorbIntoBundle(
    userId: string,
    type: NotificationType,
    payload: Record<string, unknown>,
  ): Promise<Notification | null> {
    const bundleKey = bundleKeyFor(type, payload);
    if (!bundleKey) return null;
    const existing = await this.notifications.findOne({
      where: {
        userId,
        type,
        bundleKey,
        read: false,
        createdAt: MoreThan(this.bundleCutoff()),
      },
      order: { createdAt: 'DESC' },
    });
    if (!existing) return null;
    const now = new Date();
    const otherActorCount = existing.otherActorCount + 1;
    // The lookup matched an unread row, so it was showing in the bell. A
    // `hide` landing between that lookup and this write would leave the new
    // event on a row the dropdown skips, so the write puts the row back in
    // the bell. On the usual path the column is already null.
    await this.notifications.update({ id: existing.id }, {
      payload,
      otherActorCount,
      createdAt: now,
      hiddenFromBellAt: null,
    } as QueryDeepPartialEntity<Notification>);
    existing.payload = payload;
    existing.otherActorCount = otherActorCount;
    existing.createdAt = now;
    existing.hiddenFromBellAt = null;
    return existing;
  }

  /**
   * The fan-out sibling of `absorbIntoBundle`: every recipient who already holds
   * an unread row for this subject, mapped to their updated row.
   *
   * Two queries for the whole batch rather than two per recipient. The count is
   * incremented in SQL (`other_actor_count + 1`) instead of being read and
   * written back, so two overlapping fan-outs cannot both write the same value
   * and lose one of the events.
   */
  private async absorbIntoBundlesForRecipients(
    userIds: string[],
    type: NotificationType,
    payload: Record<string, unknown>,
  ): Promise<Map<string, Notification>> {
    const absorbed = new Map<string, Notification>();
    const bundleKey = bundleKeyFor(type, payload);
    if (!bundleKey || !userIds.length) return absorbed;
    const rows = await this.notifications.find({
      where: {
        userId: In([...new Set(userIds)]),
        type,
        bundleKey,
        read: false,
        createdAt: MoreThan(this.bundleCutoff()),
      },
      order: { createdAt: 'DESC' },
    });
    // One row per recipient: `find` is ordered newest-first, so the first row
    // seen for a recipient is the one that absorbs. A recipient with older
    // duplicates (written before this table had a bundle key) keeps them; they
    // age out through the retention sweep rather than being rewritten here.
    for (const row of rows) {
      if (!absorbed.has(row.userId)) absorbed.set(row.userId, row);
    }
    if (!absorbed.size) return absorbed;
    const now = new Date();
    // Clears `hiddenFromBellAt` for the same reason `absorbIntoBundle` does: a
    // `hide` racing the lookup above must not bury the new event.
    await this.notifications
      .createQueryBuilder()
      .update(Notification)
      .set({
        payload,
        createdAt: now,
        otherActorCount: () => '"other_actor_count" + 1',
        hiddenFromBellAt: null,
      } as QueryDeepPartialEntity<Notification>)
      .whereInIds([...absorbed.values()].map((row) => row.id))
      .execute();
    for (const row of absorbed.values()) {
      row.payload = payload;
      row.otherActorCount += 1;
      row.createdAt = now;
      row.hiddenFromBellAt = null;
    }
    return absorbed;
  }

  /** The oldest `createdAt` an unread row may have and still absorb an event. */
  private bundleCutoff(): Date {
    return new Date(Date.now() - NOTIFICATION_BUNDLE_WINDOW_MS);
  }

  // --- Per-community volume --------------------------------------------------

  /**
   * The subset of `userIds` whose own level for the community this notification
   * belongs to still wants it.
   *
   * Applies ONLY to the four community-chatter types below and to the badge
   * and gift types (`CommunityBadgeEarned`, `CommunityGiftReceived`). The list
   * is a whitelist, and that is the load-bearing detail: `source: 'community'`
   * is also on the payload of "you were banned", "your role changed", "the
   * community was archived". Gating those on a level would let muting a
   * community silence the news that you are no longer in it, which is exactly
   * the kind of thing a mute must never be able to do.
   *
   * The levels mirror `CommunityPostsService`'s existing fan-out filter, so a
   * post filtered there and a reply filtered here answer to the same setting:
   *  - `all`: everything.
   *  - `announcements`: what an owner or mod marked as an announcement, plus
   *    the badge and gift types.
   *  - `mentions`: the badge and gift types only. `Mention` is outside this
   *    set and is never gated, so being named still reaches the member.
   *  - `muted`: none of these.
   *
   * Fails OPEN at every step. A payload with no `communitySlug`, a slug that no
   * longer resolves, or a recipient with no roster row all keep the notification:
   * a bell that rings when it was unsure is recoverable, silence is not.
   */
  private async communityGatedRecipients(
    userIds: string[],
    type: NotificationType,
    payload: Record<string, unknown>,
  ): Promise<string[]> {
    const levels = COMMUNITY_LEVELS_WANTING[type];
    if (!levels || !userIds.length) return userIds;
    const slug = payload?.communitySlug;
    if (typeof slug !== 'string' || !slug) return userIds;
    const community = await this.communities.findOne({
      where: { slug },
      select: { id: true },
    });
    if (!community) return userIds;
    const memberships = await this.communityMembers.find({
      where: {
        communityId: community.id,
        userId: In([...new Set(userIds)]),
      },
      select: { userId: true, notificationLevel: true },
    });
    const levelByUserId = new Map(
      memberships.map((membership) => [
        membership.userId,
        membership.notificationLevel,
      ]),
    );
    return userIds.filter((userId) => {
      const level = levelByUserId.get(userId);
      // No roster row: not a member of this community, so this level cannot
      // speak for them. Keep the notification.
      if (level === undefined) return true;
      return levels.includes(level);
    });
  }

  /**
   * Announce a persisted notification on the internal event bus. The chat
   * gateway listens and pushes it to the recipient's live sockets as
   * `notification:new`; emitting only after the write means a pushed
   * notification always has a row behind it.
   *
   * `emit` is synchronous and fire-and-forget — a listener that throws must
   * never fail the write that produced the notification.
   */
  private announce(notification: Notification): void {
    const event: NotificationCreatedEvent = {
      userId: notification.userId,
      notification,
    };
    this.eventEmitter.emit(NOTIFICATION_CREATED, event);
  }

  /**
   * Announce that `userId`'s own rows changed read state or were deleted.
   * The chat gateway relays it as `notification:changed` so the member's
   * other tabs and devices refetch their bell. Same synchronous
   * fire-and-forget `emit` as `announce()`: a throwing listener must never
   * fail the write.
   */
  private announceStateChanged(userId: string): void {
    const event: NotificationStateChangedEvent = { userId };
    this.eventEmitter.emit(NOTIFICATION_STATE_CHANGED, event);
  }

  /**
   * Announce one notification-type WRITE (as opposed to `announce()` above,
   * which announces one persisted ROW). `PushNotificationListener` consumes
   * only this event: one batch, however many recipients it holds, becomes one
   * category-preference query, one shared-actor lookup, and one
   * `pushService.sendToUsers(allRecipientIds)` call — instead of doing all
   * three per recipient, which is what looping `announce()` alone produced
   * for a many-recipient fan-out (e.g. an event update pushed to every RSVP).
   */
  private announceBatch(
    userIds: string[],
    type: NotificationType,
    payload: Record<string, unknown>,
    actorId: string | null,
    representative: Notification,
  ): void {
    const event: NotificationBatchCreatedEvent = {
      userIds,
      type,
      payload,
      actorId,
      notification: representative,
    };
    this.eventEmitter.emit(NOTIFICATION_BATCH_CREATED, event);
  }
}
