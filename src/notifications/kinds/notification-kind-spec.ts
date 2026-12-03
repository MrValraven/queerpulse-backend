import type { CommunityKind } from '../../communities/entities/community.entity';
import type { PushPayload } from '../../push/push.service';
import type { Profile } from '../../users/entities/profile.entity';
import type { Notification } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';

/**
 * The notification kind spec: every fact about one `NotificationType` in one
 * entry. The complete map lives in `notification-kinds.ts`, typed
 * `Record<NotificationType, NotificationKindSpec>`, so a kind with no entry
 * fails the build. The per-domain files beside this one hold the entries.
 *
 * Callers read the facts through the derived views the old modules still
 * export (`ACTOR_PAYLOAD_KEY`, `NOTIFICATION_TYPE_CATEGORY`, `bundleKeyFor`,
 * `toClientPayload`, `RICH_PUSH_COPY_PT`) or through `notificationKindSpec`.
 * The push listener runs one generic path over `KindPush`.
 */

/**
 * Why a kind has no member switch. The four reasons are the ones
 * `ALWAYS_DELIVERED_NOTIFICATION_TYPES` documents:
 *  - `always:safety`: moderation, reports, appeals, a security alert.
 *  - `always:lifecycle`: account lifecycle (export ready, deletion warning).
 *  - `always:governance`: governance of something the member belongs to or
 *    runs.
 *  - `always:decision`: a decision on something the member asked for.
 *
 * `always:unlisted` is a kind that sits in neither the category map nor that
 * list. It is delivered always, the safe default the old `Partial` map gave
 * a kind nobody had classified, and it stays out of
 * `ALWAYS_DELIVERED_NOTIFICATION_TYPES` so that list keeps its meaning.
 */
export type AlwaysDeliveredReason =
  | 'always:safety'
  | 'always:lifecycle'
  | 'always:governance'
  | 'always:decision'
  | 'always:unlisted';

/** The member switch that silences a kind, or the reason it has none. */
export type NotificationDelivery =
  NotificationPreferenceCategory | AlwaysDeliveredReason;

/** The category a delivery names, or `null` for an always-delivered kind. */
export function categoryOfDelivery(
  delivery: NotificationDelivery,
): NotificationPreferenceCategory | null {
  return delivery.startsWith('always:')
    ? null
    : (delivery as NotificationPreferenceCategory);
}

/**
 * One push copy key's text, in the four places a push renders it.
 *
 * `en` and `pt` are the service worker's catalog (the frontend's
 * `pushMessages.ts` tables are generated from them), which Android and the
 * desktop browsers render. The backend renders the plain `title` and `body`
 * itself (iOS prints those as sent): its English is `enOnServer ?? en` and its
 * Portuguese (`RICH_PUSH_COPY_PT`) is `ptOnServer ?? pt`.
 *
 * The two optional server fields record drift the move found and kept word
 * for word. Each one is an open decision for the user: deleting the field
 * makes iOS read what the service worker reads.
 */
export interface PushCopyText {
  /** Service worker English. */
  readonly en: string;
  /** Service worker Portuguese. */
  readonly pt: string;
  /** Server English fallback, only where it differs from `en`. */
  readonly enOnServer?: string;
  /**
   * Server Portuguese, only where it differs from `pt`. `null` keeps the key
   * out of `RICH_PUSH_COPY_PT` (the server never renders it in Portuguese).
   */
  readonly ptOnServer?: string | null;
  /**
   * `false` keeps the key out of the generated service worker catalog. A key
   * only the server renders has no service worker text today, and adding one
   * would change what Android shows.
   */
  readonly isInServiceWorkerCatalog?: boolean;
}

/** Push copy keyed by its full `push:` catalog key. */
export type PushCopyEntries = Readonly<Record<string, PushCopyText>>;

/** Reads typed fields off a notification payload. */
export interface PayloadReader {
  /** A non-empty string field, or `undefined`. */
  string(key: string): string | undefined;
  /** A finite number field, or `undefined`. */
  number(key: string): number | undefined;
  /** The raw value, for the few fields that are neither. */
  raw(key: string): unknown;
}

export function payloadReaderOf(
  payload: Record<string, unknown> | null | undefined,
): PayloadReader {
  return {
    string(key) {
      const value = payload?.[key];
      return typeof value === 'string' && value ? value : undefined;
    },
    number(key) {
      const value = payload?.[key];
      return typeof value === 'number' && Number.isFinite(value)
        ? value
        : undefined;
    },
    raw(key) {
      return payload?.[key];
    },
  };
}

/** Where a push opens, and the community kind its link was built from. */
export interface PushLinkTarget {
  readonly url: string;
  readonly communityKind: CommunityKind | null;
}

/** The link lookups that need the database, served by the push listener. */
export interface KindPushLinks {
  /** A mention, reply or topic post's destination (`threadTarget`). */
  threadTarget(): Promise<PushLinkTarget>;
  /** A community push's destination (`communityTarget`). */
  communityTarget(): Promise<PushLinkTarget>;
  /** The kind of the community a slug names, `null` when unresolved. */
  communityKindOf(
    communitySlug: string | undefined,
  ): Promise<CommunityKind | null>;
}

/** What a kind's `render` reads. */
export interface KindPushContext {
  readonly notification: Notification;
  readonly payload: PayloadReader;
  /** The resolved actor, `null` when the kind resolves none or it is gone. */
  readonly actor: Profile | null;
  /** The actor's display name, `Someone` when there is none. */
  readonly actorName: string;
  readonly links: KindPushLinks;
}

/** One push as a kind renders it; the generic path adds the rest. */
export interface KindPushMessage {
  readonly url: string;
  readonly titleKey: string;
  readonly bodyKey: string;
  /** Omitted: the push's `l10n` carries no `params` at all. */
  readonly params?: Record<string, string>;
  /** Added to `l10n` when not null or undefined (book club copy variant). */
  readonly communityKind?: CommunityKind | null;
  /** Default: the actor's icon when the kind resolves an actor. */
  readonly isIconShown?: boolean;
  /**
   * Server English that is not the interpolated `en` template, for the few
   * kinds whose English fallback says something the template cannot.
   */
  readonly englishTitle?: string;
  readonly englishBody?: string;
  readonly actions?: PushPayload['actions'];
  /** Default: the row's `createdAt`. A woken Go together invite sends the
   *  time the invite was first made. */
  readonly timestamp?: number;
}

/** Behaviour that needs the database, run by the push listener by name. */
export type KindPushHook =
  /** Folds out recipients the message push already covers; names a Go
   *  together chat's member by first name. */
  | 'mention'
  /** One new-release push per recipient per artist per UTC day. */
  | 'releaseDailyClaim';

/** How a kind pushes from `PushNotificationListener`. */
export interface KindPush {
  /** Every copy key this kind can send, book club variants included. */
  readonly copy: PushCopyEntries;
  /** Default: the delivery's category, or no gate for an always kind. */
  readonly gate?: NotificationPreferenceCategory | 'none';
  /** A missing one sends no push; checked before the gate. */
  readonly requiredPayloadKeys?: readonly string[];
  /**
   * A payload check the required keys cannot say (one of two ids, a known
   * role); `false` sends no push. Checked before the gate, so a malformed
   * row costs no preference query.
   */
  readonly isPushable?: (payload: PayloadReader) => boolean;
  /** Default: `resolved` when the kind has an `actorKey`. */
  readonly actor?: 'resolved' | 'none';
  readonly hook?: KindPushHook;
  /** Pass `GENERIC_PUSH_COPY.notification` explicitly to the preview split. */
  readonly hiddenPreviewCopy?: 'notification';
  /** `genericNewSignIn` sends the fixed sign-in copy by language, unsplit. */
  readonly sendMode?: 'previewSplit' | 'genericNewSignIn';
  /** The push, or `null` to send none (a malformed payload). */
  readonly render: (
    context: KindPushContext,
  ) => KindPushMessage | null | Promise<KindPushMessage | null>;
}

/** Every fact about one notification kind. */
export interface NotificationKindSpec {
  readonly delivery: NotificationDelivery;
  /** Payload key holding the acting member's user id, or `null`. */
  readonly actorKey: string | null;
  /** Keys forwarded to the client beside `COMMON_PAYLOAD_KEYS`. */
  readonly clientPayloadKeys: readonly string[];
  /** Keys forwarded only on a row whose `recipientRole` is `owner`. */
  readonly ownerOnlyClientPayloadKeys: readonly string[];
  /** Subject fields a row bundles on, first non-empty string wins. */
  readonly bundleOn: readonly string[];
  /** Text keys the data export leaves out. */
  readonly exportWithheldTextKeys: readonly string[];
  /** The export keeps `actorId` although the bell never names the actor. */
  readonly isExportActorKept: boolean;
  /** One of the Studio safety notices (`STUDIO_SAFETY_NOTICE_TYPES`). */
  readonly isStudioSafetyNotice: boolean;
  /** `false` only for a kind the bell never lists (`new_message`). */
  readonly isShownInBell: boolean;
  /**
   * `null`: never pushes. `elsewhere`: pushes from its own sender (the
   * message and event reminder pushes), never from the generic path. Their
   * copy keys live in `push-copy-extra.ts`.
   */
  readonly push: KindPush | 'elsewhere' | null;
}

/** A kind entry as written: `delivery` is the only required fact. */
export type NotificationKindInput = Pick<NotificationKindSpec, 'delivery'> &
  Partial<Omit<NotificationKindSpec, 'delivery'>>;

/** A kind entry with every unset fact at its default. */
export function kind(input: NotificationKindInput): NotificationKindSpec {
  return {
    actorKey: null,
    clientPayloadKeys: [],
    ownerOnlyClientPayloadKeys: [],
    bundleOn: [],
    exportWithheldTextKeys: [],
    isExportActorKept: false,
    isStudioSafetyNotice: false,
    isShownInBell: true,
    push: null,
    ...input,
  };
}

/** Matches a `{token}` in a push copy template. */
const INTERPOLATION = /\{(\w+)\}/g;

/**
 * Replace `{token}` placeholders; an unknown token is left as it is. The same
 * rule as the service worker's `formatPushCopy`.
 */
export function interpolatePushCopy(
  template: string,
  params: Record<string, string> | undefined,
): string {
  if (!params) return template;
  return template.replace(INTERPOLATION, (match, token: string) => {
    const value = params[token];
    return value === undefined ? match : value;
  });
}
