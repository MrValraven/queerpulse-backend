import { defineFeatureAccess } from '../feature-access-grants/feature-access';
import { NotificationType } from '../notifications/entities/notification.entity';
import { StudioAccessGrant } from './entities/studio-access-grant.entity';
import {
  AccessRequestRow,
  AdminStudioAccessRequest,
  decodeAccessRequestCursor,
  encodeAccessRequestCursor,
  toAdminStudioAccessRequest,
} from './studio-landing-response';
import {
  STUDIO_AUDIT_ACTIONS,
  STUDIO_LANDING_JOIN_SOURCES,
  STUDIO_LIMITS,
  studioError,
} from './studio.constants';
import { STUDIO_ACCESS_GRANTED } from './studio.events';

/**
 * Studio access grants and requests (Studio v1, landing v2 contract 12) on
 * the shared feature access module. The artist flag `wants_to_release` is the
 * priority column: Waiting for Studio lists artists first and counts them as
 * `artistCount`. A dismiss is quiet for the member, and it deletes the row
 * and writes an audit row naming the member in one transaction, the way a
 * grant and a revoke write theirs. The invite filing (contract 13) reads
 * both Studio page sources and files the artist flag from the artist call.
 *
 * Imports no Studio service, so the services, the guard and the auth
 * module's invite filing can all read it.
 */
export const STUDIO_ACCESS = defineFeatureAccess<
  'studio',
  AccessRequestRow,
  AdminStudioAccessRequest
>({
  feature: 'studio',
  tables: {
    grants: 'studio_access_grants',
    requests: 'studio_access_requests',
  },
  grantEntity: StudioAccessGrant,
  auditActions: {
    granted: STUDIO_AUDIT_ACTIONS.accessGranted,
    revoked: STUDIO_AUDIT_ACTIONS.accessRevoked,
    requestDismissed: STUDIO_AUDIT_ACTIONS.accessRequestDismissed,
  },
  grantedEvent: STUDIO_ACCESS_GRANTED,
  error: (code) => studioError(code),
  memberNotFound: () => studioError('studio_member_not_found'),
  requests: {
    priorityColumn: 'wants_to_release',
    pageSize: STUDIO_LIMITS.accessRequestsPageSize,
    decodeCursor: (cursor) => {
      const decoded = decodeAccessRequestCursor(cursor);
      return decoded
        ? {
            isPriority: decoded.wantsToRelease,
            createdAt: decoded.createdAt,
            id: decoded.id,
          }
        : null;
    },
    encodeCursor: (position) =>
      encodeAccessRequestCursor({
        wantsToRelease: position.isPriority === true,
        createdAt: position.createdAt,
        id: position.id,
      }),
    toItem: (row, memberRef) => toAdminStudioAccessRequest(row, memberRef),
  },
  inviteFiling: {
    sources: [
      STUDIO_LANDING_JOIN_SOURCES.listener,
      STUDIO_LANDING_JOIN_SOURCES.artist,
    ],
    prioritySource: STUDIO_LANDING_JOIN_SOURCES.artist,
    skipsGrantHolders: false,
  },
  alert: {
    notificationType: NotificationType.StudioAccessGranted,
    backgroundErrorTag: 'studio-access-granted-alert',
  },
});
