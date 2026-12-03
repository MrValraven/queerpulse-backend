import { NotificationType } from './entities/notification.entity';
import {
  NOTIFICATION_KIND_VALUES,
  categoryOfKind,
  notificationKindSpec,
} from './kinds/notification-kinds';
import { NotificationPreferenceCategory } from './notification-preference-category';

// The enum has its own module so the kind spec files can import it without
// a cycle through this file, which reads the kind spec.
export { NotificationPreferenceCategory };

/** Every category, in the order the settings pane lists them. */
export const NOTIFICATION_PREFERENCE_CATEGORIES = Object.values(
  NotificationPreferenceCategory,
);

/**
 * Which categories the member may toggle. Both channels default ON, so a member
 * who never opens settings keeps every notification exactly as before.
 */
export const DEFAULT_PREFERENCE_ENABLED = true;

/**
 * Maps a concrete `NotificationType` to the toggle that governs it: each
 * kind's `delivery` in the kind spec (`src/notifications/kinds/`), where the
 * reason for every classification is written beside the kind. A kind with no
 * category has no member switch and is always delivered.
 *
 * The kind spec is a complete map, so every kind is classified: a category,
 * one of the four always-delivered reasons below, or `always:unlisted` (a
 * kind delivered always without a written reason, the default the old
 * partial map gave an unclassified kind).
 *
 * `NewMessage` has a category so the push path can gate on it, even though
 * no in-app `new_message` row is ever written in live mode (the Messages
 * inbox is that surface); the push listener is where this category bites.
 */
export const NOTIFICATION_TYPE_CATEGORY: Readonly<
  Partial<Record<NotificationType, NotificationPreferenceCategory>>
> = Object.fromEntries(
  NOTIFICATION_KIND_VALUES.flatMap((type) => {
    const category = categoryOfKind(type);
    return category === null ? [] : [[type, category]];
  }),
);

/** Studio safety and moderation: the six in-app claim and track notices,
 *  in enum order (the order the enum migration adds them). None has a
 *  category, none bundles, none is pushed. */
export const STUDIO_SAFETY_NOTICE_TYPES: readonly NotificationType[] =
  NOTIFICATION_KIND_VALUES.filter(
    (type) => notificationKindSpec(type).isStudioSafetyNotice,
  );

/**
 * The `NotificationType`s that deliberately have NO member switch, grouped by
 * the reason. This list is documentation with teeth: it is the answer to "what
 * can this platform still put in front of me that I did not ask for?", and
 * `notification-preferences.spec.ts` asserts that nothing appears both here and
 * in `NOTIFICATION_TYPE_CATEGORY`, so a type can never be classified twice.
 *
 * A type in NEITHER place is still always delivered (see the map above). That is
 * the safe default for a decision or outcome type added after this list was
 * written, and the reason the two are not asserted to be exhaustive together.
 *
 * Four reasons, and nothing else qualifies:
 *  1. **Safety and moderation.** A moderation outcome, an appeal or report
 *     result, a ban, a security sign-in alert. The platform's word about what
 *     happened to you, always delivered.
 *  2. **Account lifecycle.** An export that is ready to download, a deletion
 *     about to finalise, promotion to full member. Time-bounded, and
 *     irreversible if missed.
 *  3. **Governance of something you belong to or run.** Your role changed, the
 *     community was archived, frozen or handed to someone else, you were removed
 *     from a roster or a shared persona.
 *  4. **A decision on something you asked for.** An application, claim,
 *     nomination or join request that was approved or declined, or a gathering
 *     you are attending that moved or was cancelled.
 */
export const ALWAYS_DELIVERED_NOTIFICATION_TYPES: readonly NotificationType[] =
  NOTIFICATION_KIND_VALUES.filter((type) => {
    const delivery = notificationKindSpec(type).delivery;
    return delivery.startsWith('always:') && delivery !== 'always:unlisted';
  });

/** The category a type belongs to, or `null` when it has no member switch. */
export function categoryForType(
  type: NotificationType,
): NotificationPreferenceCategory | null {
  return categoryOfKind(type);
}

/** One category's per-channel state, as served to and accepted from the client. */
export interface NotificationPreferenceState {
  inApp: boolean;
  push: boolean;
}

/**
 * The full preference map: every category with its effective state (a category
 * with no stored override reports the default ON for both channels). Mirrors the
 * entity by hand — there is no global serializer (see the API-response-mapping
 * notes), and the raw row's `userId`/timestamps are never leaked.
 */
export interface NotificationPreferencesResponse {
  preferences: Record<string, NotificationPreferenceState>;
}
