import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import { COMMUNITY_KINDS } from './community.kinds';
import { EVENT_KINDS } from './events.kinds';
import { LISTING_KINDS } from './listings.kinds';
import {
  categoryOfDelivery,
  type NotificationKindSpec,
  type PushCopyEntries,
  type PushCopyText,
} from './notification-kind-spec';
import { PEOPLE_KINDS } from './people.kinds';
import { PLATFORM_KINDS } from './platform.kinds';
import { PUSH_COPY_EXTRA } from './push-copy-extra';
import { STUDIO_KINDS } from './studio.kinds';

/**
 * Every notification kind's spec, one entry per `NotificationType`. A kind
 * missing from every domain file fails the build here. A kind written in two
 * domain files would let the later spread win silently, which
 * `notification-kinds.spec.ts` rules out by counting the domain entries.
 */
export const NOTIFICATION_KINDS: Readonly<
  Record<NotificationType, NotificationKindSpec>
> = {
  ...PEOPLE_KINDS,
  ...EVENT_KINDS,
  ...COMMUNITY_KINDS,
  ...STUDIO_KINDS,
  ...LISTING_KINDS,
  ...PLATFORM_KINDS,
} satisfies Record<NotificationType, NotificationKindSpec>;

/** The domain maps, for the spec that checks no kind is written twice. */
export const NOTIFICATION_KIND_DOMAINS: readonly Readonly<
  Partial<Record<NotificationType, NotificationKindSpec>>
>[] = [
  PEOPLE_KINDS,
  EVENT_KINDS,
  COMMUNITY_KINDS,
  STUDIO_KINDS,
  LISTING_KINDS,
  PLATFORM_KINDS,
];

/** Every kind, in enum order. */
export const NOTIFICATION_KIND_VALUES: readonly NotificationType[] =
  Object.values(NotificationType);

/** The spec for one kind. */
export function notificationKindSpec(
  type: NotificationType,
): NotificationKindSpec {
  return NOTIFICATION_KINDS[type];
}

/** The category that silences a kind, or `null` when it has none. */
export function categoryOfKind(
  type: NotificationType,
): NotificationPreferenceCategory | null {
  const spec = NOTIFICATION_KINDS[type];
  return spec ? categoryOfDelivery(spec.delivery) : null;
}

/**
 * Every push copy key with its text: the keys each kind sends, then the keys
 * in `push-copy-extra.ts` (the message and event reminder senders, the quiz
 * show, the generic copy). A key two
 * kinds share holds the same text in both (`notification-kinds.spec.ts`), so
 * the first one written wins.
 */
export function pushCopyCatalog(): Readonly<Record<string, PushCopyText>> {
  const catalog: Record<string, PushCopyText> = {};
  const addEntries = (entries: PushCopyEntries) => {
    for (const [key, text] of Object.entries(entries)) {
      if (!(key in catalog)) catalog[key] = text;
    }
  };
  for (const type of NOTIFICATION_KIND_VALUES) {
    const spec = NOTIFICATION_KINDS[type];
    if (spec.push !== null && spec.push !== 'elsewhere') {
      addEntries(spec.push.copy);
    }
  }
  addEntries(PUSH_COPY_EXTRA);
  return catalog;
}

/** The catalog, built once on first use. */
let cachedPushCopyCatalog: Readonly<Record<string, PushCopyText>> | null = null;

export function sharedPushCopyCatalog(): Readonly<
  Record<string, PushCopyText>
> {
  cachedPushCopyCatalog ??= pushCopyCatalog();
  return cachedPushCopyCatalog;
}

/** The English the server writes into a push's plain fields for a key. */
export function serverEnglishOf(text: PushCopyText): string {
  return text.enOnServer ?? text.en;
}

/**
 * The Portuguese table the server renders a rich push with
 * (`RICH_PUSH_COPY_PT`): every key whose `ptOnServer` is not `null`.
 */
export function serverPortugueseTable(): Readonly<Record<string, string>> {
  const table: Record<string, string> = {};
  for (const [key, text] of Object.entries(sharedPushCopyCatalog())) {
    if (text.ptOnServer === null) continue;
    table[key] = text.ptOnServer ?? text.pt;
  }
  return table;
}

/**
 * One language of the service worker catalog, the source of the frontend's
 * generated push copy: every key not marked server only.
 */
export function serviceWorkerTable(
  language: 'en' | 'pt',
): Readonly<Record<string, string>> {
  const table: Record<string, string> = {};
  for (const [key, text] of Object.entries(sharedPushCopyCatalog())) {
    if (text.isInServiceWorkerCatalog === false) continue;
    table[key] = text[language];
  }
  return table;
}

/**
 * Every payload key the data export leaves out for a kind: its withheld text
 * keys, then `actorId` unless the bell names the actor by that key or the
 * kind keeps it (`isExportActorKept`). `NotificationsExportContributor`
 * (`notifications/notifications-export-contributors.ts`) applies this rule
 * to every exported notification.
 */
export function exportWithheldPayloadKeysOf(type: NotificationType): string[] {
  const spec = NOTIFICATION_KINDS[type];
  const isActorKept = spec.actorKey === 'actorId' || spec.isExportActorKept;
  return [...spec.exportWithheldTextKeys, ...(isActorKept ? [] : ['actorId'])];
}
