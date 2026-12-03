import type { PushPayload } from './push.service';
import { serverPortugueseTable } from '../notifications/kinds/notification-kinds';

/**
 * The Portuguese rich-push copy (PRD-325), for a member whose
 * `member_preferences.language` is `pt` and who shows lock-screen previews.
 *
 * Why the backend renders it: iOS never runs the service worker, so it prints
 * the plain `title`/`body` exactly as sent. Those were always English, which
 * left a Portuguese member's iPhone reading "Mariana accepted your connection
 * request." The service worker on every other engine still localises from the
 * `l10n` keys, which stay in the payload untouched.
 *
 * One key, one Portuguese text: each value is the `pt` text of its key in the
 * kind spec (`src/notifications/kinds/`), the same text the service worker
 * table in `queerpulse/src/pushMessages.generated.ts` is generated from, so
 * one notification reads the same on an iPhone and on Android. A key whose
 * spec carries `ptOnServer` is the exception: it keeps the server wording
 * that drifted from the worker before the two were one table, and
 * `notification-kinds.spec.ts` names every such key. The keys are the ones a
 * rich push carries (`PushNotificationListener`, `PushListener`, the event
 * reminders). The generic hidden-preview, test and new-sign-in copy lives in
 * `generic-push-copy.ts` and is left out here.
 */
export const RICH_PUSH_COPY_PT: Readonly<Record<string, string>> =
  serverPortugueseTable();

/** Mirrors `formatPushCopy`'s `{token}` interpolation in `pushMessages.ts`. */
const INTERPOLATION = /\{(\w+)\}/g;

/** A `{token}` still unresolved after interpolation. */
const UNRESOLVED_TOKEN = /\{\w+\}/;

/** Replace `{token}` placeholders; an unknown token is left as it is. */
function interpolate(
  template: string,
  params: Record<string, string> | undefined,
): string {
  if (!params) return template;
  return template.replace(INTERPOLATION, (match, token: string) => {
    const value = params[token];
    return value === undefined ? match : value;
  });
}

/**
 * The rich payload with its plain `title`, `body` and action labels rendered
 * from `catalog`, by the same rules the service worker's `formatPushCopy` and
 * `formatPushActions` apply: a field whose key is absent or unknown keeps its
 * English text, and a title that still holds an unresolved `{token}` keeps
 * the English title. Every other field, `l10n` included, travels unchanged.
 */
export function localizeRichPayload(
  payload: PushPayload,
  catalog: Readonly<Record<string, string>>,
): PushPayload {
  const titleKey = payload.l10n?.titleKey;
  const bodyKey = payload.l10n?.bodyKey;
  const params = payload.l10n?.params;

  const titleTemplate = titleKey !== undefined ? catalog[titleKey] : undefined;
  const bodyTemplate = bodyKey !== undefined ? catalog[bodyKey] : undefined;
  const interpolatedTitle =
    titleTemplate !== undefined
      ? interpolate(titleTemplate, params)
      : undefined;

  return {
    ...payload,
    title:
      interpolatedTitle !== undefined &&
      !UNRESOLVED_TOKEN.test(interpolatedTitle)
        ? interpolatedTitle
        : payload.title,
    body:
      bodyTemplate !== undefined
        ? interpolate(bodyTemplate, params)
        : payload.body,
    ...(payload.actions
      ? {
          actions: payload.actions.map((action) => {
            const localizedTitle =
              action.titleKey !== undefined
                ? catalog[action.titleKey]
                : undefined;
            return localizedTitle !== undefined
              ? { ...action, title: localizedTitle }
              : action;
          }),
        }
      : {}),
  };
}

/**
 * True when `localized` renders exactly what `original` does: same title,
 * same body, same action labels. A DM whose title is a name and whose body
 * is the message text has no key to translate, so its Portuguese payload is
 * the English one and the two recipient groups can share one send.
 */
export function rendersIdentically(
  original: PushPayload,
  localized: PushPayload,
): boolean {
  return (
    original.title === localized.title &&
    original.body === localized.body &&
    (original.actions ?? []).every(
      (action, index) => action.title === localized.actions?.[index]?.title,
    )
  );
}
