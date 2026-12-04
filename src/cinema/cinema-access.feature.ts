import { defineFeatureAccess } from '../feature-access-grants/feature-access';
import { NotificationType } from '../notifications/entities/notification.entity';
import {
  AdminCinemaAccessRequest,
  CinemaAccessRequestRow,
  decodeCinemaAccessRequestCursor,
  encodeCinemaAccessRequestCursor,
  toAdminCinemaAccessRequest,
} from './cinema-access-response';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LANDING_JOIN_SOURCE,
  CINEMA_LIMITS,
  cinemaError,
} from './cinema.constants';
import { CINEMA_ACCESS_GRANTED } from './cinema.events';
import { CinemaAccessGrant } from './entities/cinema-access-grant.entity';

/**
 * Cinema access grants and requests on the shared feature access module.
 * No priority column: the Waiting list reads oldest first. A dismiss runs in
 * a transaction and audits the member when a row went. The invite filing
 * reads the Cinema page source and skips a member who already holds a grant.
 *
 * Imports no Cinema service, so the services, the guard, the upload check
 * and the auth module's invite filing can all read it.
 */
export const CINEMA_ACCESS = defineFeatureAccess<
  'cinema',
  CinemaAccessRequestRow,
  AdminCinemaAccessRequest
>({
  feature: 'cinema',
  tables: {
    grants: 'cinema_access_grants',
    requests: 'cinema_access_requests',
  },
  grantEntity: CinemaAccessGrant,
  auditActions: {
    granted: CINEMA_AUDIT_ACTIONS.accessGranted,
    revoked: CINEMA_AUDIT_ACTIONS.accessRevoked,
    requestDismissed: CINEMA_AUDIT_ACTIONS.accessRequestDismissed,
  },
  grantedEvent: CINEMA_ACCESS_GRANTED,
  error: (code) => cinemaError(code),
  memberNotFound: () => cinemaError('cinema_member_not_found'),
  requests: {
    priorityColumn: null,
    pageSize: CINEMA_LIMITS.accessRequestsPageSize,
    decodeCursor: (cursor) => {
      const decoded = decodeCinemaAccessRequestCursor(cursor);
      return decoded
        ? { isPriority: null, createdAt: decoded.createdAt, id: decoded.id }
        : null;
    },
    encodeCursor: (position) =>
      encodeCinemaAccessRequestCursor({
        createdAt: position.createdAt,
        id: position.id,
      }),
    toItem: (row, memberRef) => toAdminCinemaAccessRequest(row, memberRef),
  },
  inviteFiling: {
    sources: [CINEMA_LANDING_JOIN_SOURCE],
    prioritySource: null,
    skipsGrantHolders: true,
  },
  alert: {
    notificationType: NotificationType.CinemaAccessGranted,
    backgroundErrorTag: 'cinema-access-granted-alert',
  },
});
