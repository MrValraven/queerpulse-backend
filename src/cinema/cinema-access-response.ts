import { MemberRef } from '../common/member-ref';
import type { FeatureAccessGrantResponse } from '../feature-access-grants/feature-grant-ledger';

/** `GET /cinema/me` (contract 3.1). `hasPendingRequest` reads false whenever `hasAccess`. */
export interface CinemaMe {
  hasAccess: boolean;
  hasPendingRequest: boolean;
  canManage: boolean;
}

/** The answer to `POST /cinema/access-requests`. */
export interface CinemaAccessRequestState {
  hasPendingRequest: true;
  requestedAt: string;
}

/** A member's Cinema grant on the wire. */
export type CinemaAccessGrantResponse = FeatureAccessGrantResponse;

/** One member waiting for Cinema access, for staff. */
export interface AdminCinemaAccessRequest {
  id: string;
  member: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
  requestedAt: string;
  isFromInvite: boolean;
}

export interface AdminCinemaAccessRequestPage {
  items: AdminCinemaAccessRequest[];
  nextCursor: string | null;
  totalCount: number;
}

/** The raw columns the Waiting page query selects. */
export interface CinemaAccessRequestRow {
  id: string;
  user_id: string;
  created_at: Date;
  is_from_invite: boolean;
}

/** The Waiting keyset position: `(created_at ASC, id ASC)`. */
export interface CinemaAccessRequestCursor {
  createdAt: Date;
  id: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Base64url of `<createdAt ISO>|<id>`. */
export function encodeCinemaAccessRequestCursor(
  cursor: CinemaAccessRequestCursor,
): string {
  return Buffer.from(
    `${cursor.createdAt.toISOString()}|${cursor.id}`,
    'utf8',
  ).toString('base64url');
}

/** Never throws: anything malformed reads as no cursor (the first page). */
export function decodeCinemaAccessRequestCursor(
  cursor: string | undefined,
): CinemaAccessRequestCursor | null {
  if (!cursor) {
    return null;
  }
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  const [isoTimestamp, id, ...extraParts] = decoded.split('|');
  if (!isoTimestamp || !id || extraParts.length > 0 || !UUID_PATTERN.test(id)) {
    return null;
  }
  const createdAt = new Date(isoTimestamp);
  if (Number.isNaN(createdAt.getTime())) {
    return null;
  }
  return { createdAt, id };
}

/** A waiting row. `memberRef` is null when the member has no profile: the slug and name read ''. */
export function toAdminCinemaAccessRequest(
  row: CinemaAccessRequestRow,
  memberRef: MemberRef | null,
): AdminCinemaAccessRequest {
  return {
    id: row.id,
    member: {
      id: row.user_id,
      slug: memberRef?.slug ?? '',
      displayName: memberRef
        ? `${memberRef.firstName} ${memberRef.lastName}`.trim()
        : '',
      avatarUrl: memberRef?.avatarUrl ?? null,
    },
    requestedAt: row.created_at.toISOString(),
    isFromInvite: row.is_from_invite,
  };
}
