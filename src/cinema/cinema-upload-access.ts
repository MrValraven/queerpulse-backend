import { Repository } from 'typeorm';
import { parseStorageKey } from '../storage/storage-key';
import { UPLOAD_KIND_SPECS } from '../storage/upload-kinds';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { CINEMA_ACCESS } from './cinema-access.feature';
import { cinemaError } from './cinema.constants';
import { canMaintainCinema, isCinemaModerator } from './cinema-staff';

/** The two upload kinds Cinema adds to `POST /uploads/presign`. */
export type CinemaUploadKind = 'cinema-poster' | 'cinema-captions';

/** One indexed read: whether the member holds a Cinema access grant. */
export const CINEMA_GRANT_EXISTS_SQL = CINEMA_ACCESS.sql.grantExists;

/**
 * Who may mint a write credential for a Cinema upload kind.
 *
 * - `cinema-captions`: a Cinema maintainer only (Moderator, Admin or the
 *   `editorial` grant), else 403 `cinema_captions_upload_not_maintainer`.
 * - `cinema-poster`: a Moderator or Admin (no lookup), a member holding a
 *   Cinema access grant, or a holder of the `editorial` grant, else 403
 *   `cinema_access_required`.
 */
export async function assertCinemaPresignAllowed(
  staffRoles: Repository<UserStaffRole>,
  caller: { userId: string; role: string },
  kind: CinemaUploadKind,
): Promise<void> {
  if (kind === 'cinema-captions') {
    const isMaintainer = await canMaintainCinema(staffRoles, caller);
    if (!isMaintainer) {
      throw cinemaError('cinema_captions_upload_not_maintainer');
    }
    return;
  }
  if (isCinemaModerator(caller)) return;
  const grantRows: unknown[] = await staffRoles.manager.query(
    CINEMA_GRANT_EXISTS_SQL,
    [caller.userId],
  );
  if (grantRows.length > 0) return;
  const isMaintainer = await canMaintainCinema(staffRoles, caller);
  if (!isMaintainer) {
    throw cinemaError('cinema_access_required');
  }
}

/**
 * Refuses, with 422 `cinema_upload_wrong_kind`, a storage key that is not one
 * of `kind` (another upload kind, an external URL, a malformed value). A null
 * or undefined key means "no file" and passes.
 */
export function assertCinemaUploadKey(
  key: string | null | undefined,
  kind: CinemaUploadKind,
): void {
  if (key === null || key === undefined) return;
  const parsedPrefix = parseStorageKey(key)?.prefix;
  if (parsedPrefix !== UPLOAD_KIND_SPECS[kind].prefix) {
    throw cinemaError('cinema_upload_wrong_kind');
  }
}

const UTF8_BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];
const WEBVTT_SIGNATURE = [0x57, 0x45, 0x42, 0x56, 0x54, 0x54];
// Space, tab, carriage return, line feed.
const WEBVTT_TERMINATORS = new Set([0x20, 0x09, 0x0d, 0x0a]);

/**
 * Whether a file's leading bytes open a WebVTT document: an optional UTF-8
 * byte order mark, then `WEBVTT`, then the end of the data or one space, tab,
 * carriage return or line feed (so `WEBVTTX` is refused).
 */
export function isWebVttPrefix(bytes: Uint8Array): boolean {
  const hasByteOrderMark = UTF8_BYTE_ORDER_MARK.every(
    (byteValue, index) => bytes[index] === byteValue,
  );
  const signatureStart = hasByteOrderMark ? UTF8_BYTE_ORDER_MARK.length : 0;
  const hasSignature = WEBVTT_SIGNATURE.every(
    (byteValue, index) => bytes[signatureStart + index] === byteValue,
  );
  if (!hasSignature) return false;
  const nextByte = bytes[signatureStart + WEBVTT_SIGNATURE.length];
  return nextByte === undefined || WEBVTT_TERMINATORS.has(nextByte);
}
