import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { shownAvatarValue } from '../common/member-ref';
import { reportBackgroundError } from '../common/report-background-error';
import { Notification } from '../notifications/entities/notification.entity';
import {
  categoryOfDelivery,
  interpolatePushCopy,
  payloadReaderOf,
  type KindPushHook,
  type KindPushLinks,
} from '../notifications/kinds/notification-kind-spec';
import {
  notificationKindSpec,
  serverEnglishOf,
  sharedPushCopyCatalog,
} from '../notifications/kinds/notification-kinds';
import { NOTIFICATION_BATCH_CREATED } from '../notifications/notification.events';
import type { NotificationBatchCreatedEvent } from '../notifications/notification.events';
import { bundleKeyFor } from '../notifications/notification-bundling';
import { actorIdOf } from '../notifications/notification-response';
import { NotificationPreferenceCategory } from '../notifications/notification-preferences';
import { NotificationPreferencesService } from '../notifications/notification-preferences.service';
import { NotificationDeliveryService } from '../notifications/notification-delivery.service';
import { NotificationPushThrottleService } from '../notifications/notification-push-throttle.service';
import { Conversation } from '../messaging/entities/conversation.entity';
import {
  displayNameFor,
  memberNameOptionsFor,
} from '../messaging/message-response';
import { CommunityKindLookupService } from '../communities/community-kind-lookup.service';
import {
  communityPathFor,
  communityPostPathFor,
} from '../communities/community-paths';
import { CommunityKind } from '../communities/entities/community.entity';
import { gatheringPath } from '../events/event-paths';
import { isStorageKey } from '../storage/storage-key';
import { Profile } from '../users/entities/profile.entity';
import { GENERIC_PUSH_COPY } from './generic-push-copy';
import { PushMessageListener } from './push.listener';
import { PushPreviewPrivacyService } from './push-preview-privacy.service';
import type { PushPayload } from './push.service';

/**
 * PRD-512: the push fatigue window. A member pushed about one bundled subject
 * (a busy forum thread, a community's new posts, a followed topic, an
 * event's RSVPs, a persona's updates: whatever `bundleKeyFor` collapses
 * onto one bell row) is not pushed about that same subject again until this
 * long has passed. The in-app row is always written; only the buzz is
 * quieted.
 */
export const PUSH_FATIGUE_WINDOW_MS = 15 * 60 * 1000;

/** The throttle bucket prefix, so these keys never meet another caller's. */
const PUSH_FATIGUE_BUCKET_PREFIX = 'push-fatigue';

/**
 * Turns persisted in-app notifications into phone pushes, for the kinds whose
 * spec in `src/notifications/kinds/` carries a `push`. `NOTIFICATION_BATCH_CREATED`
 * fires once per WRITE (one recipient from `NotificationsService.create`, or
 * a whole fan-out from `NotificationsService.createForRecipients`) carrying
 * `{ userIds, type, payload, actorId, notification }`: a single representative
 * row plus the full recipient list, so one listener covers every pushed kind
 * without touching the emitting services and without re-running the category
 * gate, actor lookup or send once per recipient (that per-row cost is exactly
 * what `NOTIFICATION_CREATED`, a different event consumed by the chat gateway
 * for the live socket feed, would produce; see `notification.events.ts`).
 *
 * A kind pushes only when its spec says so: `push: null` never pushes. Two
 * exclusions are load-bearing: `NewMessage` and `EventReminder` push from
 * `push.listener.ts` and `event-reminders.service.ts`, so their spec says
 * `push: 'elsewhere'` and this listener leaves them alone, or they would
 * double-send.
 *
 * Every push sets an English `title`/`body` fallback and
 * `l10n.titleKey`/`bodyKey` (+ resolved `params`) so the service worker can
 * localise (queerpulse/src/pushMessages.ts, generated from the same copy).
 * `PushPreviewPrivacyService` renders the same keys in Portuguese for a `pt`
 * member (PRD-325) from `RICH_PUSH_COPY_PT`, which the kind spec also feeds,
 * so a kind's copy is written once, on its entry. Display strings (actor name,
 * event title) are resolved best-effort for `params`; the whole handler is
 * wrapped in try/catch so a failed lookup degrades to the English fallback or
 * skips entirely: a push side effect must never throw back into the emitter.
 *
 * ---------------------------------------------------------------------------
 * LOCK-SCREEN PRIVACY: send through `previewPrivacy`, never `pushService` (ID-13)
 * ---------------------------------------------------------------------------
 * The generic path composes the RICH payload (the actor's name in `body`,
 * their name again in `l10n.params`, their avatar in `icon`) and hands it to
 * `PushPreviewPrivacyService.sendSplitByPreviewPreference`, which splits the
 * recipient list by `member_preferences.hide_push_previews` and sends the
 * generic payload to anyone hiding previews.
 *
 * This has to happen HERE, on the server, because iOS never runs the service
 * worker's push handler: it renders the payload's plain `title`/`body`
 * itself. A name that reaches an iPhone in a payload reaches its lock screen.
 * See `push-preview-privacy.service.ts` for the whole argument.
 *
 * Calling `this.pushService.sendToUsers` directly is a privacy bug even when
 * the copy looks harmless today, because the copy is what changes. The ONE
 * exception in this file is `pushSecurityNewSignIn`, which has no rich variant
 * at all, because its only copy is already generic. It sends through
 * `previewPrivacy.sendGenericByLanguage`, which picks the member's language
 * and skips the preview split. It says so at its own docstring.
 */
@Injectable()
export class PushNotificationListener {
  private readonly logger = new Logger(PushNotificationListener.name);

  constructor(
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    private readonly previewPrivacy: PushPreviewPrivacyService,
    private readonly notificationPreferences: NotificationPreferencesService,
    private readonly notificationDelivery: NotificationDeliveryService,
    // PRD-336: lets `pushMention` ask, for a message-source mention, which
    // recipients `PushMessageListener` is already covering with a merged
    // push for the identical message (see `pushMention`'s own doc).
    private readonly pushMessageListener: PushMessageListener,
    // PRD-423: tells `pushMention` whether a message mention comes from a
    // matched Go together chat, where members see first names only.
    @InjectRepository(Conversation)
    private readonly conversations: Repository<Conversation>,
    // Studio new-release push: the once-per-artist-per-UTC-day claim stamps
    // `pushed_at` on the recipient's row.
    @InjectRepository(Notification)
    private readonly notificationRows: Repository<Notification>,
    // PRD-512: the per-member push fatigue cap, see `PUSH_FATIGUE_WINDOW_MS`.
    private readonly pushThrottle: NotificationPushThrottleService,
    // Book clubs: a push about a community holds only its slug, so the kind
    // (`community` or `book_club`) is read here to build the right link and
    // to tag `l10n.communityKind` for the service worker's copy variant.
    private readonly communityKinds: CommunityKindLookupService,
  ) {}

  @OnEvent(NOTIFICATION_BATCH_CREATED)
  async handleNotificationBatchCreated(
    event: NotificationBatchCreatedEvent,
  ): Promise<void> {
    try {
      const { notification } = event;
      // Quiet hours, applied ONCE for the whole batch and before the kind's
      // push path, so every kind inherits it and none can forget to.
      //
      // This suppresses the PUSH and nothing else. The in-app row was already
      // written by `NotificationsService` before this event fired, so a member
      // inside their window loses no notification: it is waiting in the bell
      // when they wake up. Withholding the buzz is the entire promise the
      // setting makes, and the 3am push that contradicted it is the bug this
      // closes.
      const audibleUserIds =
        await this.notificationDelivery.recipientsOutsideQuietHours(
          event.userIds,
        );
      // PRD-512: the fatigue cap, applied once here for the same reason as
      // quiet hours, so every push path inherits it.
      const userIds = this.recipientsPastFatigueWindow(
        audibleUserIds,
        notification,
      );
      if (userIds.length === 0) return;
      await this.pushFromSpec(userIds, notification);
    } catch (error) {
      // Push is best-effort and must never affect notification delivery.
      reportBackgroundError(this.logger, 'push-on-notification-batch', error);
    }
  }

  /**
   * The one push path every kind runs (C1). It reads the kind's `KindPush` in
   * `src/notifications/kinds/` and does, in this order: required payload
   * fields, the preference gate, the hook, the actor, the kind's `render`, the
   * English fallback from the shared catalog, then the send. A kind whose spec
   * has no push, or pushes elsewhere, sends nothing here.
   */
  private async pushFromSpec(
    userIds: string[],
    notification: Notification,
  ): Promise<void> {
    const spec = notificationKindSpec(notification.type);
    const kindPush = spec?.push;
    if (!kindPush || kindPush === 'elsewhere') return;
    const payload = payloadReaderOf(notification.payload);
    const isPayloadComplete = (kindPush.requiredPayloadKeys ?? []).every(
      (key) => payload.string(key) !== undefined,
    );
    if (!isPayloadComplete) return;
    if (kindPush.isPushable && !kindPush.isPushable(payload)) return;
    const gateCategory =
      kindPush.gate === 'none'
        ? null
        : (kindPush.gate ?? categoryOfDelivery(spec.delivery));
    const gatedUserIds = gateCategory
      ? await this.pushEnabledRecipients(userIds, gateCategory)
      : userIds;
    if (gatedUserIds.length === 0) return;
    const recipientUserIds = await this.recipientsAfterHook(
      kindPush.hook,
      gatedUserIds,
      notification,
    );
    if (recipientUserIds.length === 0) return;
    if (kindPush.sendMode === 'genericNewSignIn') {
      await this.pushSecurityNewSignIn(recipientUserIds, notification);
      return;
    }
    const isActorResolved =
      (kindPush.actor ?? (spec.actorKey ? 'resolved' : 'none')) === 'resolved';
    const actor = isActorResolved
      ? await this.resolveActor(notification)
      : null;
    const actorName =
      kindPush.hook === 'mention'
        ? await this.mentionActorName(notification, actor)
        : this.displayName(actor);
    const message = await kindPush.render({
      notification,
      payload,
      actor,
      actorName,
      links: this.linksFor(notification),
    });
    if (!message) return;
    const catalog = sharedPushCopyCatalog();
    const englishOf = (key: string): string => {
      const text = catalog[key];
      return text
        ? interpolatePushCopy(serverEnglishOf(text), message.params)
        : '';
    };
    const isIconShown = message.isIconShown ?? isActorResolved;
    const richPayload: PushPayload = {
      title: message.englishTitle ?? englishOf(message.titleKey),
      body: message.englishBody ?? englishOf(message.bodyKey),
      tag: `notification:${notification.id}`,
      data: { url: message.url },
      ...(isIconShown ? this.iconOf(actor) : {}),
      ...(message.actions ? { actions: message.actions } : {}),
      l10n: this.withCommunityKind(
        {
          titleKey: message.titleKey,
          bodyKey: message.bodyKey,
          ...(message.params ? { params: message.params } : {}),
        },
        message.communityKind ?? null,
      ),
      timestamp: message.timestamp ?? notification.createdAt.getTime(),
    };
    if (kindPush.hiddenPreviewCopy === 'notification') {
      await this.previewPrivacy.sendSplitByPreviewPreference(
        recipientUserIds,
        richPayload,
        GENERIC_PUSH_COPY.notification,
      );
      return;
    }
    await this.previewPrivacy.sendSplitByPreviewPreference(
      recipientUserIds,
      richPayload,
    );
  }

  /** The recipients a kind's hook leaves, or all of them without a hook. */
  private async recipientsAfterHook(
    hook: KindPushHook | undefined,
    userIds: string[],
    notification: Notification,
  ): Promise<string[]> {
    if (hook === 'mention') {
      return this.payloadString(notification, 'source') === 'message'
        ? this.dropRecipientsAlreadyCoveredByMessagePush(notification, userIds)
        : userIds;
    }
    if (hook === 'releaseDailyClaim') {
      return this.claimTodaysReleasePush(userIds, notification);
    }
    return userIds;
  }

  /** The database-backed link lookups a kind's `render` may call. */
  private linksFor(notification: Notification): KindPushLinks {
    return {
      threadTarget: () => this.threadTarget(notification),
      communityTarget: () => this.communityTarget(notification),
      communityKindOf: (communitySlug) =>
        this.resolvedCommunityKindOf(communitySlug),
    };
  }

  /**
   * PRD-512: drops each recipient already pushed about this notification's
   * bundled subject inside `PUSH_FATIGUE_WINDOW_MS`, through
   * `NotificationPushThrottleService`. A type that never bundles (an outcome,
   * a decision, a security alert, a mention) has no subject to repeat, so it
   * always passes. The in-app row was written before this event fired, which
   * is the contract the throttle requires of its callers.
   */
  private recipientsPastFatigueWindow(
    userIds: string[],
    notification: Notification,
  ): string[] {
    const bundleKey = bundleKeyFor(notification.type, notification.payload);
    if (!bundleKey || userIds.length === 0) return userIds;
    return this.pushThrottle.allowedRecipients(
      userIds,
      `${PUSH_FATIGUE_BUCKET_PREFIX}:${bundleKey}`,
      PUSH_FATIGUE_WINDOW_MS,
      // One bucket per subject, so the whole family is pruned on each call.
      `${PUSH_FATIGUE_BUCKET_PREFIX}:`,
    );
  }

  /**
   * PRD-423: the mentioning member's name as the chat itself spells it. A
   * mention inside a matched Go together group chat (the conversation has
   * `isGoTogetherChat`) names the member by first name only, the way the
   * chat introduces strangers; every other mention uses the full name. A
   * conversation that cannot be read falls back to the full name, as before.
   */
  private async mentionActorName(
    notification: Notification,
    actor: Profile | null,
  ): Promise<string> {
    const conversationId = this.payloadString(notification, 'conversationId');
    if (
      !actor ||
      this.payloadString(notification, 'source') !== 'message' ||
      !conversationId
    ) {
      return this.displayName(actor);
    }
    const conversation = await this.conversations.findOne({
      where: { id: conversationId },
      select: { id: true, isGoTogetherChat: true, eventMatchGroupId: true },
    });
    const nameOptions = memberNameOptionsFor(conversation);
    if (!nameOptions.isMatchedGroup) return this.displayName(actor);
    return displayNameFor(actor, nameOptions) || 'Someone';
  }

  /**
   * PRD-336: the subset of `recipientUserIds` who are NOT among the exact
   * recipients `PushMessageListener` is (or will be) sending its own merged,
   * mention-aware message push to for `notification`'s underlying message.
   * Only called for a `source: 'message'` mention.
   *
   * Reads `conversationId` + `actorId` straight off the notification's own
   * payload (both already written by `MentionNotificationService.notify` for
   * every `message`-source mention) rather than looking the message back up,
   * and fails open on a missing/malformed payload field: an unresolvable
   * conversation or actor means "cannot fold", so nothing is dropped and this
   * push still reaches everyone it always did.
   */
  private async dropRecipientsAlreadyCoveredByMessagePush(
    notification: Notification,
    recipientUserIds: string[],
  ): Promise<string[]> {
    const conversationId = this.payloadString(notification, 'conversationId');
    const actorId = actorIdOf(notification);
    if (!conversationId || !actorId) return recipientUserIds;
    const coveredUserIds =
      await this.pushMessageListener.eligibleMessagePushRecipientUserIds(
        conversationId,
        actorId,
        recipientUserIds,
      );
    if (coveredUserIds.size === 0) return recipientUserIds;
    return recipientUserIds.filter((userId) => !coveredUserIds.has(userId));
  }

  /**
   * At most one new-release push per recipient per artist per UTC day. In one
   * statement, stamps `pushed_at` on each recipient's persona-bundle row and
   * returns the recipients that had no stamp from today yet; the rest already
   * heard from this artist today and get the in-app row only. Bundle
   * absorption leaves `pushed_at` alone, so the stamp outlives a later release
   * folding into the row. A payload with no persona id has no bundle to
   * limit, so every recipient passes.
   */
  private async claimTodaysReleasePush(
    userIds: string[],
    notification: Notification,
  ): Promise<string[]> {
    const bundleKey = bundleKeyFor(notification.type, notification.payload);
    if (!bundleKey) return userIds;
    const now = new Date();
    const startOfUtcDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const claimed: { user_id: string }[] = await this.notificationRows.query(
      `UPDATE "notifications" AS "row"
          SET "pushed_at" = now()
        WHERE "row"."user_id" = ANY($1::uuid[])
          AND "row"."type" = $2::notifications_type_enum
          AND "row"."bundle_key" = $3
          AND "row"."created_at" >= $4
          AND ("row"."pushed_at" IS NULL OR "row"."pushed_at" < $4)
          AND NOT EXISTS (
            SELECT 1 FROM "notifications" "earlier"
             WHERE "earlier"."user_id" = "row"."user_id"
               AND "earlier"."type" = "row"."type"
               AND "earlier"."bundle_key" = "row"."bundle_key"
               AND "earlier"."pushed_at" >= $4
          )
       RETURNING "row"."user_id"::text AS "user_id"`,
      [userIds, notification.type, bundleKey, startOfUtcDay],
    );
    const claimedUserIds = new Set(claimed.map((row) => row.user_id));
    return userIds.filter((userId) => claimedUserIds.has(userId));
  }

  private async communityTarget(
    notification: Notification,
  ): Promise<{ url: string; communityKind: CommunityKind | null }> {
    const communitySlug = this.payloadString(notification, 'communitySlug');
    if (!communitySlug) return { url: '/communities', communityKind: null };
    const communityKind = await this.resolvedCommunityKindOf(communitySlug);
    return {
      url: communityPathFor(
        communityKind ?? CommunityKind.Community,
        communitySlug,
      ),
      communityKind,
    };
  }

  /**
   * The kind of the community a slug names, or null when no slug was given
   * or no community has it any more. A failed lookup also reads as null: the
   * push still goes out with the community link, because a kind read must
   * never cost a member the push.
   */
  private async resolvedCommunityKindOf(
    communitySlug: string | undefined,
  ): Promise<CommunityKind | null> {
    if (!communitySlug) return null;
    try {
      return await this.communityKinds.kindForSlug(communitySlug);
    } catch (error) {
      this.logger.warn(
        `Community kind lookup failed for slug ${communitySlug}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /**
   * Adds `communityKind` to a push's `l10n` when the lookup resolved, so the
   * service worker can pick the book club copy variant. Left off otherwise.
   */
  private withCommunityKind(
    l10n: NonNullable<PushPayload['l10n']>,
    communityKind: CommunityKind | null,
  ): NonNullable<PushPayload['l10n']> {
    return communityKind === null ? l10n : { ...l10n, communityKind };
  }

  /**
   * "A new device signed in to your account" (ID-06).
   *
   * THE ONE SENDER IN THIS FILE THAT DOES NOT SPLIT BY PREVIEW PREFERENCE, and
   * the reason is that there is nothing to split: this copy is already the
   * generic copy (`GENERIC_PUSH_COPY.newSignIn`). It goes through
   * `sendGenericByLanguage` so the plain fields iOS prints are in the
   * member's stored language (PRD-325). It names no member, carries no
   * actor, no avatar and no image, so hiding previews would replace one
   * non-identifying sentence with a vaguer one and cost the member the single
   * fact that makes the notification worth unlocking for.
   *
   * THE DEVICE LABEL IS DELIBERATELY ABSENT from the body. "Safari on iPhone"
   * is right on the in-app row and on `/account/sessions`, where the member is
   * already looking at their own account. On a lock screen it is a detail a
   * bystander can read, and it changes nothing about what the member does next:
   * they open the app either way. The label is in the notification payload and
   * on the sessions page, one tap away.
   *
   * Deep-links to `/account/sessions`, the one place the member can end the
   * session they do not recognise.
   */
  private async pushSecurityNewSignIn(
    userIds: string[],
    notification: Notification,
  ): Promise<void> {
    const copy = GENERIC_PUSH_COPY.newSignIn;
    await this.previewPrivacy.sendGenericByLanguage(
      userIds,
      {
        title: copy.title,
        body: copy.body,
        tag: `notification:${notification.id}`,
        data: { url: '/account/sessions' },
        l10n: {
          titleKey: copy.titleKey,
          // ENG-228. A key the service-worker catalog (`pushMessages.ts`)
          // actually holds; the old `notifications:` key lived only in the app
          // catalogs, so the worker could never localise this body.
          bodyKey: copy.bodyKey,
        },
        timestamp: notification.createdAt.getTime(),
      },
      copy,
    );
  }

  // --- Shared helpers -------------------------------------------------------

  /**
   * The subset of `userIds` that still want a phone push for `category` — one
   * batched `recipientsPushEnabled` query for the WHOLE notification-type
   * batch, not one call per recipient (the fix for the N+1 this listener used
   * to reintroduce on `NOTIFICATION_CREATED`'s per-recipient fan-out — see
   * `NOTIFICATION_BATCH_CREATED`'s docstring).
   */
  private async pushEnabledRecipients(
    userIds: string[],
    category: NotificationPreferenceCategory,
  ): Promise<string[]> {
    return this.notificationPreferences.recipientsPushEnabled(
      userIds,
      category,
    );
  }

  /**
   * The acting member's profile, or `null` when the type carries no actor or the
   * actor can no longer be resolved. Reuses `actorIdOf` (the same per-type
   * payload-key map the bell uses) so actor resolution stays in one place.
   */
  private async resolveActor(
    notification: Notification,
  ): Promise<Profile | null> {
    const actorId = actorIdOf(notification);
    if (!actorId) return null;
    return (
      (await this.profiles.findOne({ where: { userId: actorId } })) ?? null
    );
  }

  private displayName(profile: Profile | null): string {
    if (!profile) return 'Someone';
    const name = [profile.firstName, profile.lastName]
      .filter((part) => !!part)
      .join(' ')
      .trim();
    return name || 'Someone';
  }

  /**
   * A conditional `{ icon }` spread: the actor's avatar, but ONLY when it is an
   * absolute public https URL a push client can fetch without our session cookie
   * (the same public-https-only rule as `push.listener.ts`). A storage-key
   * avatar resolves to our auth-gated `/files/*` route, which would render as a
   * broken image, so such an avatar leaves `icon` off entirely.
   *
   * ENG-412: an actor who hid their photo (`photoVisible` false) sends no icon
   * at all, the same switch feed, messaging and listings honour. A face on a
   * recipient's lock screen is the most visible place that photo could leak.
   * `resolveActor` loads the whole profile row, so the flag is always present.
   */
  private iconOf(
    profile: Profile | null,
  ): { icon: string } | Record<string, never> {
    const raw = shownAvatarValue(profile);
    return raw && !isStorageKey(raw) && raw.startsWith('https://')
      ? { icon: raw }
      : {};
  }

  /**
   * Where a mention, reply or topic push opens, plus the community kind the link was built from. The kind is
   * set only for a community-sourced push whose slug resolved, so the caller
   * can tag `l10n.communityKind`. A source other than `community`, or a
   * payload with no community slug, runs no kind query.
   */
  private async threadTarget(
    notification: Notification,
  ): Promise<{ url: string; communityKind: CommunityKind | null }> {
    const source = this.payloadString(notification, 'source');
    if (source === 'forum') {
      const threadSlug = this.payloadString(notification, 'threadSlug');
      if (threadSlug) {
        return { url: `/thread/${threadSlug}`, communityKind: null };
      }
    }
    if (source === 'community') {
      // The POST's own permalink, mirroring SOC-02 on the bell row: a
      // community with no `postId` (a notification about the community itself)
      // falls back to the community page rather than to the list. The prefix
      // follows the community's kind, and a slug that no longer resolves
      // keeps `/community/`.
      const communitySlug = this.payloadString(notification, 'communitySlug');
      if (communitySlug) {
        const communityKind = await this.resolvedCommunityKindOf(communitySlug);
        const linkKind = communityKind ?? CommunityKind.Community;
        const postId = this.payloadString(notification, 'postId');
        return {
          url: postId
            ? communityPostPathFor(linkKind, communitySlug, postId)
            : communityPathFor(linkKind, communitySlug),
          communityKind,
        };
      }
    }
    return {
      url: this.nonCommunityThreadUrl(notification),
      communityKind: null,
    };
  }

  private nonCommunityThreadUrl(notification: Notification): string {
    const source = this.payloadString(notification, 'source');
    if (source === 'message') {
      // `/messages?c=<conversationId>&m=<messageId>` is the deep-link contract
      // `useMessageDeepLinks` already honours (open that thread, then scroll to
      // and highlight that message). Same shape `push.listener.ts` uses for a
      // plain new-message push, plus the message id a mention can name.
      const conversationId = this.payloadString(notification, 'conversationId');
      if (conversationId) {
        const messageId = this.payloadString(notification, 'messageId');
        const conversationParam = encodeURIComponent(conversationId);
        return messageId
          ? `/messages?c=${conversationParam}&m=${encodeURIComponent(messageId)}`
          : `/messages?c=${conversationParam}`;
      }
    }
    if (source === 'event') {
      // A mention written in a gathering's description opens that gathering.
      const eventSlug = this.payloadString(notification, 'eventSlug');
      if (eventSlug) return gatheringPath(eventSlug);
    }
    return '/notifications';
  }

  private payloadString(
    notification: Notification,
    key: string,
  ): string | undefined {
    const value = notification.payload?.[key];
    return typeof value === 'string' && value ? value : undefined;
  }
}
