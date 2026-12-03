import { NotificationType } from '../entities/notification.entity';
import { NotificationPreferenceCategory } from '../notification-preference-category';
import {
  categoryOfDelivery,
  type PushCopyText,
} from './notification-kind-spec';
import {
  NOTIFICATION_KIND_DOMAINS,
  NOTIFICATION_KIND_VALUES,
  NOTIFICATION_KINDS,
  categoryOfKind,
  exportWithheldPayloadKeysOf,
  pushCopyCatalog,
  serverPortugueseTable,
  serviceWorkerTable,
} from './notification-kinds';
import { PUSH_COPY_EXTRA } from './push-copy-extra';

/** Every push copy entry each kind writes, with the kind that wrote it. */
function copyEntriesByKind(): {
  type: string;
  key: string;
  text: PushCopyText;
}[] {
  const entries: { type: string; key: string; text: PushCopyText }[] = [];
  for (const type of NOTIFICATION_KIND_VALUES) {
    const push = NOTIFICATION_KINDS[type].push;
    if (push === null || push === 'elsewhere') continue;
    for (const [key, text] of Object.entries(push.copy)) {
      entries.push({ type, key, text });
    }
  }
  return entries;
}

describe('notification kind spec', () => {
  it('writes every kind in exactly one domain file', () => {
    const writtenKinds = NOTIFICATION_KIND_DOMAINS.flatMap((domain) =>
      Object.keys(domain),
    );
    expect(writtenKinds).toHaveLength(NOTIFICATION_KIND_VALUES.length);
    expect(new Set(writtenKinds).size).toBe(NOTIFICATION_KIND_VALUES.length);
    for (const type of NOTIFICATION_KIND_VALUES) {
      expect(NOTIFICATION_KINDS[type]).toBeDefined();
    }
  });

  it('leaves the message and event reminder pushes to their own senders', () => {
    expect(NOTIFICATION_KINDS[NotificationType.NewMessage].push).toBe(
      'elsewhere',
    );
    expect(NOTIFICATION_KINDS[NotificationType.EventReminder].push).toBe(
      'elsewhere',
    );
  });

  it('lists every kind in the bell except new_message', () => {
    const hiddenKinds = NOTIFICATION_KIND_VALUES.filter(
      (type) => !NOTIFICATION_KINDS[type].isShownInBell,
    );
    expect(hiddenKinds).toEqual([NotificationType.NewMessage]);
  });

  it('reads a kind category from its delivery', () => {
    expect(categoryOfKind(NotificationType.VouchReceived)).toBe(
      NotificationPreferenceCategory.Vouches,
    );
    expect(categoryOfKind(NotificationType.ModerationOutcome)).toBeNull();
    for (const type of NOTIFICATION_KIND_VALUES) {
      const category = categoryOfDelivery(NOTIFICATION_KINDS[type].delivery);
      if (category !== null) {
        expect(Object.values(NotificationPreferenceCategory)).toContain(
          category,
        );
      }
    }
  });

  it('gates a push on a category the settings pane lists', () => {
    for (const type of NOTIFICATION_KIND_VALUES) {
      const push = NOTIFICATION_KINDS[type].push;
      if (push === null || push === 'elsewhere') continue;
      if (push.gate === undefined || push.gate === 'none') continue;
      expect(Object.values(NotificationPreferenceCategory)).toContain(
        push.gate,
      );
    }
  });

  it('writes a copy key two kinds share with the same text on both', () => {
    const textByKey = new Map<string, PushCopyText>();
    for (const { key, text } of copyEntriesByKind()) {
      const earlierText = textByKey.get(key);
      if (earlierText) expect(text).toEqual(earlierText);
      textByKey.set(key, text);
    }
    for (const key of Object.keys(PUSH_COPY_EXTRA)) {
      expect(textByKey.has(key)).toBe(false);
    }
  });

  it('gives every copy key an English and a Portuguese text', () => {
    for (const [key, text] of Object.entries(pushCopyCatalog())) {
      expect({ key, hasEnglish: text.en.length > 0 }).toEqual({
        key,
        hasEnglish: true,
      });
      expect({ key, hasPortuguese: text.pt.length > 0 }).toEqual({
        key,
        hasPortuguese: true,
      });
    }
  });

  it('keeps a server-only key out of the service worker tables', () => {
    const catalog = pushCopyCatalog();
    const englishTable = serviceWorkerTable('en');
    const portugueseTable = serviceWorkerTable('pt');
    for (const [key, text] of Object.entries(catalog)) {
      const isInServiceWorker = text.isInServiceWorkerCatalog !== false;
      expect(key in englishTable).toBe(isInServiceWorker);
      expect(key in portugueseTable).toBe(isInServiceWorker);
    }
    expect(Object.keys(englishTable)).toEqual(Object.keys(portugueseTable));
  });

  it('renders the server Portuguese from ptOnServer, or pt when unset', () => {
    const serverTable = serverPortugueseTable();
    for (const [key, text] of Object.entries(pushCopyCatalog())) {
      if (text.ptOnServer === null) {
        expect(key in serverTable).toBe(false);
      } else {
        expect(serverTable[key]).toBe(text.ptOnServer ?? text.pt);
      }
    }
  });

  /**
   * iOS prints the server's words and Android prints the service worker's, so
   * a key that carries a `ptOnServer` or `enOnServer` string shows members
   * different words by phone. Server and worker read the same `en` and `pt`
   * today. Adding an override is a deliberate decision that also changes
   * this test.
   */
  it('gives no key a server copy that differs from the service worker', () => {
    const catalogEntries = Object.entries(pushCopyCatalog());
    const portugueseOverrideKeys = catalogEntries
      .filter(([, text]) => typeof text.ptOnServer === 'string')
      .map(([key]) => key);
    const englishOverrideKeys = catalogEntries
      .filter(([, text]) => typeof text.enOnServer === 'string')
      .map(([key]) => key);
    expect(portugueseOverrideKeys).toEqual([]);
    expect(englishOverrideKeys).toEqual([]);
  });

  it('withholds actorId from the export unless the bell names it', () => {
    expect(
      exportWithheldPayloadKeysOf(NotificationType.CommunityReply),
    ).toEqual(['excerpt']);
    expect(
      exportWithheldPayloadKeysOf(NotificationType.CommunityRoleChanged),
    ).toContain('actorId');
    expect(
      exportWithheldPayloadKeysOf(NotificationType.CommunityInviteReceived),
    ).not.toContain('actorId');
  });

  it('withholds the post excerpt from a follower exported notifications', () => {
    expect(
      NOTIFICATION_KINDS[NotificationType.PersonaPost].exportWithheldTextKeys,
    ).toEqual(['excerpt']);
  });
});
