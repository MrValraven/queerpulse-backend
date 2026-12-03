/**
 * What a push says when the recipient has hidden lock-screen previews (ID-13).
 *
 * Every string here has to pass one test: someone reading it over the member's
 * shoulder learns that a QueerPulse notification arrived, and nothing else. No
 * name, no place, no topic, no hint at which part of the platform it came from
 * beyond the coarse category the member needs to decide whether to unlock now.
 *
 * The title is the product name on purpose. It is already on the phone's home
 * screen, so it discloses nothing a bystander could not see anyway, and it is
 * what makes the notification recognisable at a glance instead of anonymous.
 *
 * `titleKey`/`bodyKey` point at `queerpulse/src/pushMessages.ts`, the catalog
 * bundled into the service worker, so an engine that runs the worker localises
 * these. The plain `title`/`body` are the English fallback iOS renders
 * directly, and on iOS they are the ONLY thing rendered, which is the whole
 * reason the substitution lives in this file and never in `sw.ts`.
 *
 * Each text is written once, on its key in `PUSH_COPY_EXTRA`
 * (`src/notifications/kinds/push-copy-extra.ts`), the same entry the service
 * worker table is generated from, so the English and Portuguese here cannot
 * drift from what the worker shows.
 */
import { PUSH_COPY_EXTRA } from '../notifications/kinds/push-copy-extra';

export interface GenericPushCopy {
  /** English fallback title: what iOS prints verbatim. */
  title: string;
  /** English fallback body: what iOS prints verbatim. */
  body: string;
  /** Service-worker catalog key for `title`. */
  titleKey: string;
  /** Service-worker catalog key for `body`. */
  bodyKey: string;
  /**
   * The Portuguese title and body, which replace the English fallback for a
   * member whose `member_preferences.language` is `pt` (PRD-325). iOS prints
   * the plain fields verbatim, so this is the only way a Portuguese member's
   * iPhone shows Portuguese. Both read the `pt` text of the matching key.
   */
  pt: { title: string; body: string };
}

const GENERIC_TITLE_KEY = 'push:preview.hidden.title';

/** One generic copy, read from its two catalog keys. */
function genericCopy(titleKey: string, bodyKey: string): GenericPushCopy {
  const title = PUSH_COPY_EXTRA[titleKey];
  const body = PUSH_COPY_EXTRA[bodyKey];
  if (!title || !body) {
    throw new Error(
      `Generic push copy needs ${titleKey} and ${bodyKey} in PUSH_COPY_EXTRA`,
    );
  }
  return {
    title: title.en,
    body: body.en,
    titleKey,
    bodyKey,
    pt: { title: title.pt, body: body.pt },
  };
}

/**
 * `notification` and `message` are the hidden-preview variants. Calling it a
 * "message" for a DM is the most the copy can say without leaking: it tells
 * the member whether this is worth unlocking for, and a bystander learns only
 * that this platform has messages in it.
 *
 * Add a hidden-preview variant only when the extra specificity genuinely helps
 * the member decide whether to look now. "A community you are in posted" would
 * not: it names a kind of involvement the member may not want named.
 *
 * `newSignIn` and `test` are fixed copies that name nobody, so they are sent
 * as they are to every recipient through
 * `PushPreviewPrivacyService.sendGenericByLanguage`, which picks the English
 * or Portuguese plain fields per recipient (PRD-325).
 */
export const GENERIC_PUSH_COPY = {
  notification: genericCopy(GENERIC_TITLE_KEY, 'push:preview.hidden.body'),
  message: genericCopy(GENERIC_TITLE_KEY, 'push:preview.hidden.message'),
  // ID-06 / ENG-228: "a new device signed in". The same product-name title a
  // hidden-preview push uses, so the two never drift apart on a lock screen.
  newSignIn: genericCopy(GENERIC_TITLE_KEY, 'push:security.newSignIn.body'),
  // `POST /push/test`: the member's own check that delivery works.
  test: genericCopy('push:test.title', 'push:test.body'),
} as const satisfies Record<string, GenericPushCopy>;
