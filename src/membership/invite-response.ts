import { toImageUrl } from '../common/image-url';
import { User, UserStatus } from '../users/entities/user.entity';
import { Invite, InviteStatus } from './entities/invite.entity';

const DAY_MS = 24 * 60 * 60 * 1000;

// The status the recipient's landing page acts on. The frontend shows the
// welcome screen only for 'valid'; everything else routes to "invalid/expired".
export type PublicInviteStatus = 'valid' | 'expired' | 'used' | 'revoked';

export interface PublicInviterView {
  slug: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
  memberSince?: string;
  // True only for an active ambassador whose tag is visible; the welcome step
  // names them as one.
  isAmbassador: boolean;
}

export interface PublicInviteView {
  code: string;
  status: PublicInviteStatus;
  expiresAt: string | null;
  validForDays: number | null;
  memberCount: number;
  // SEC-13: the inviter's card, their note and their vouch go out only while
  // the invite can still be used: status 'valid' AND an active inviter. A
  // revoked, used or expired invite, or one from a member who has left or been
  // suspended, answers with `inviter`, `note` and `vouch` all null, so a
  // member who revoked a misdirected link withdraws their name and words with
  // it, and a deactivated member stops being shown on every link they sent.
  inviter: PublicInviterView | null;
  // Whether the member who sent this invite is still active. `false` lets the
  // landing page tell "the person who invited you is no longer here" apart from
  // a plain invalid or expired code while the `status` union stays as it is.
  // Signup rejects an inactive-inviter redemption with
  // `invite_inviter_inactive`. Only a 'valid' invite carries the real value;
  // every other status answers true, so a dead link reveals nothing about
  // whether its sender has left or been suspended.
  inviterActive: boolean;
  note: string | null;
  vouch: string | null;
}

// Explicit terminal states from the DB win over time-based expiry: an accepted
// invite is 'used' and a cancelled one is 'revoked' regardless of the clock.
// Only a still-pending invite is checked against expires_at.
export function resolveInviteStatus(
  invite: Invite,
  now: Date,
): PublicInviteStatus {
  if (invite.status === InviteStatus.Revoked) {
    return 'revoked';
  }
  if (invite.status === InviteStatus.Accepted) {
    return 'used';
  }
  if (invite.status === InviteStatus.Expired) {
    return 'expired';
  }
  if (invite.expiresAt && invite.expiresAt.getTime() <= now.getTime()) {
    return 'expired';
  }
  return 'valid';
}

// The person who redeemed the invite, surfaced on the inviter's own list so the
// UI can show "X joined". Public profile fields only — no id or email.
export interface InviteAcceptedByView {
  firstName: string;
  lastName: string;
  slug: string;
  avatarUrl: string | null;
}

// The inviter-facing row shape for GET /invites (the member's own invites).
// Carries the invite `id` (the stable handle the revoke/resend routes target)
// and a freshly-computed status so a not-yet-swept expiry reads as 'expired'
// instead of a stale 'pending'. `acceptedBy` is populated only for a 'used'
// invite; null otherwise. Still never leaks the inviter's own internal fields.
export interface MyInviteView {
  id: string;
  code: string;
  note: string | null;
  vouch: string | null;
  // The inviter's own label for the invite (who it is for). Carried only on
  // this inviter-facing view and the admin row.
  privateNote: string | null;
  email: string | null;
  status: PublicInviteStatus;
  expiresAt: string | null;
  createdAt: string;
  acceptedBy: InviteAcceptedByView | null;
}

// GET /invites/counts: the true per-tab totals behind the paginated list's
// filter tabs. Every invite resolves to exactly one of the four computed
// statuses, so `all` is their sum.
export interface MyInviteCountsView {
  all: number;
  valid: number;
  used: number;
  expired: number;
  revoked: number;
}

// `acceptedByUser` is the (optionally profile-loaded) redeemer the caller
// batch-loads for a 'used' invite; pass null/undefined for any other status.
// It is mapped in only when the computed status is 'used', so a caller that
// over-supplies it for a non-used invite still produces a null `acceptedBy`.
export function toMyInviteView(
  invite: Invite,
  now: Date,
  acceptedByUser?: User | null,
): MyInviteView {
  const status = resolveInviteStatus(invite, now);
  const acceptedProfile = acceptedByUser?.profile;
  const acceptedBy: InviteAcceptedByView | null =
    status === 'used' && acceptedProfile
      ? {
          firstName: acceptedProfile.firstName ?? '',
          lastName: acceptedProfile.lastName ?? '',
          slug: acceptedProfile.slug ?? '',
          avatarUrl: toImageUrl(acceptedProfile.avatarUrl),
        }
      : null;
  return {
    id: invite.id,
    code: invite.code,
    note: invite.note ?? null,
    vouch: invite.vouch ?? null,
    privateNote: invite.privateNote ?? null,
    email: invite.email ?? null,
    status,
    expiresAt: invite.expiresAt ? invite.expiresAt.toISOString() : null,
    createdAt: invite.createdAt.toISOString(),
    acceptedBy,
  };
}

// Builds the limited, non-sensitive payload returned by GET /invites/:code.
// Reachable by anyone holding the link, so it exposes only public profile
// fields (no emails, ids or other inviter data), and the inviter's identity,
// note and vouch only on a usable invite (see `PublicInviteView.inviter`).
//
// `inviterAvatarUrl` arrives already resolved: `InvitesService.resolveInvite`
// hands in the URL of the inviter's public copy, because every `/files/*`
// object of an ordinary kind is served to signed-in active members only and
// this link is read signed out. Left out, the card carries no photo, so the
// private avatar key can never reach this payload.
export function toPublicInviteView(
  invite: Invite,
  inviter: User | null,
  memberCount: number,
  now: Date,
  isInviterAmbassador: boolean,
  inviterAvatarUrl: string | null = null,
): PublicInviteView {
  const status = resolveInviteStatus(invite, now);
  // Only an active member can meaningfully be "your inviter": a missing row
  // (erased) or any non-active status reads as inactive.
  const isInviterActive = inviter?.status === UserStatus.Active;
  // The inviter's account state goes out only on a 'valid' invite, the one
  // case where it decides whether the link still works. A revoked, used or
  // expired invite already names its own state, so it always answers true and
  // says nothing about whether the sender has since left or been suspended.
  const inviterActive = status === 'valid' ? isInviterActive : true;
  // The configured validity window (created_at → expires_at), in whole days,
  // for the static "Valid for N days" badge.
  const validForDays = invite.expiresAt
    ? Math.round(
        (invite.expiresAt.getTime() - invite.createdAt.getTime()) / DAY_MS,
      )
    : null;
  const isUsable = status === 'valid' && isInviterActive;

  return {
    code: invite.code,
    status,
    expiresAt: invite.expiresAt ? invite.expiresAt.toISOString() : null,
    validForDays,
    memberCount,
    inviter: isUsable
      ? toPublicInviterView(inviter, isInviterAmbassador, inviterAvatarUrl)
      : null,
    inviterActive,
    note: isUsable ? (invite.note ?? null) : null,
    vouch: isUsable ? (invite.vouch ?? null) : null,
  };
}

// The inviter's public card. Called only for a usable invite, whose inviter
// is an active member with a loaded profile.
function toPublicInviterView(
  inviter: User | null,
  isInviterAmbassador: boolean,
  avatarUrl: string | null,
): PublicInviterView {
  const profile = inviter?.profile;
  // "Member since <year>": the year they became active, falling back to
  // account creation for any legacy record missing activated_at.
  const memberSince = inviter
    ? String((inviter.activatedAt ?? inviter.createdAt).getUTCFullYear())
    : undefined;
  return {
    slug: profile?.slug ?? '',
    firstName: profile?.firstName ?? '',
    lastName: profile?.lastName ?? '',
    avatarUrl,
    ...(memberSince ? { memberSince } : {}),
    isAmbassador: isInviterAmbassador,
  };
}

// The invite-quota panel on the compose page: how many personal invites the
// member has left this calendar month, and when the allowance resets. `used`
// counts every invite created since the UTC month start regardless of status
// (matching enforcement in InvitesService.assertWithinMonthlyQuota), so the
// number shown can never disagree with the number enforced.
export interface InviteQuotaView {
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string; // ISO — 00:00 UTC on the 1st of next month
  /** Current community size, for the compose page's share preview. */
  memberCount: number;
  /** False while an admin has paused this member's invites. `remaining` is
   *  then 0; `limit` and `used` keep their real values. */
  hasInviteAccess: boolean;
}

export function toInviteQuotaView(
  limit: number,
  used: number,
  resetsAt: Date,
  memberCount: number,
  hasInviteAccess: boolean,
): InviteQuotaView {
  return {
    limit,
    used,
    remaining: hasInviteAccess ? Math.max(0, limit - used) : 0,
    resetsAt: resetsAt.toISOString(),
    memberCount,
    hasInviteAccess,
  };
}
