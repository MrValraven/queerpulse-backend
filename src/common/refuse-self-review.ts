import { ForbiddenException } from '@nestjs/common';
import { codedErrorBody } from './coded-error';

/**
 * Staff review exists so that a second person decides. Every staff route that
 * approves, verifies, badges, lifts or overrides something calls this with the
 * acting user and every user the decision is about (target, owner, co-managers,
 * submitter), and it refuses with a coded 403 when the actor is one of them.
 * Precedents: SEC-37 in `ListingClaimsService.review` and
 * `AdminWriterApplicationsService` refusing a self-review.
 *
 * `null` and `undefined` entries are skipped, so callers can pass optional
 * columns (`ownerId`, `submittedBy`) without filtering them first.
 */
export function refuseSelfReview<Code extends string>(
  actorUserId: string,
  involvedUserIds: ReadonlyArray<string | null | undefined>,
  code: Code,
  message: string,
): void {
  const isActorInvolved = involvedUserIds.some(
    (involvedUserId) =>
      involvedUserId !== null &&
      involvedUserId !== undefined &&
      involvedUserId === actorUserId,
  );
  if (isActorInvolved) {
    throw new ForbiddenException(codedErrorBody(code, message));
  }
}
