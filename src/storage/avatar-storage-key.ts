import { isMemberAvatarKey, parseStorageKey } from './storage-key';
import { UPLOAD_KIND_SPECS } from './upload-kinds';

/**
 * SEC-170: whether a bare storage key names a member's profile avatar
 * object, in either shape: a legacy `avatars/<userId>/<uuid><ext>` key or an
 * owner-free `member-avatars/<uuid>/<uuid><ext>` key.
 *
 * The profile avatar is rendered as its raw `/files/<key>` URL on every
 * public surface. So a forum post photo that stores the same key (allowed
 * before ENG-753) shows the same URL, and anyone comparing URLs can tie an
 * anonymous post to the member. The forum read path renders such a key by
 * reference (`toImageUrlByReference` with `shouldRenderAvatarKeysByReference`),
 * the realign CLI's forum mode gives each such photo a forum photo copy
 * (`slot-photo-realign-cli.ts --forum`), and the avatar re-key CLI never
 * rewrites a forum photo to the avatar's new key.
 *
 * Pure: it reads the key's shape alone. Callers holding a stored value in
 * another form (`/files/<key>`, `<apiBaseUrl>/files/<key>`) collapse it to
 * the bare key first.
 */
export function isAvatarStorageKey(bareKey: string): boolean {
  return (
    isMemberAvatarKey(bareKey) ||
    parseStorageKey(bareKey) === UPLOAD_KIND_SPECS.avatar
  );
}

/**
 * SEC-170: a POSIX regular expression (Postgres `~`) that matches a stored
 * value ending in an avatar key of either shape, as a bare key or after a
 * `/files/` path. It reads the shape loosely on purpose (a superset of
 * `isAvatarStorageKey`), so a count built on it never undercounts; callers
 * that act on a value check it with `isAvatarStorageKey` first.
 */
export const AVATAR_KEY_TAIL_SQL_PATTERN =
  '(^|/)(member-)?avatars/[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}\\.[a-z0-9]+$';
