import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AmbassadorStatusService } from '../ambassadors/ambassador-status.service';
import { RecognitionEntitlementsService } from '../recognition/recognition-entitlements.service';
import { DEFAULT_INVITE_MONTHLY_QUOTA } from '../recognition/recognition.catalog';
import { resolveMonthlyInviteLimit } from './monthly-invite-limit';
import { InjectRepository } from '@nestjs/typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { randomBytes } from 'node:crypto';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  IsNull,
  LessThanOrEqual,
  MoreThan,
  MoreThanOrEqual,
  Or,
  Repository,
} from 'typeorm';
import { User, UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { SignupRejectedError } from '../auth/errors/signup-rejected.error';
import { toImageUrl } from '../common/image-url';
import { shownAvatarValue } from '../common/member-ref';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import { Invite, InviteStatus } from './entities/invite.entity';
import {
  InviteQuotaView,
  MyInviteCountsView,
  MyInviteView,
  PublicInviteStatus,
  PublicInviteView,
  resolveInviteStatus,
  toInviteQuotaView,
  toMyInviteView,
  toPublicInviteView,
} from './invite-response';

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Reason code for a member whose invites an admin has paused
 *  (`User.hasInviteAccess` false). */
export const INVITE_ACCESS_DISABLED_CODE = 'INVITE_ACCESS_DISABLED';

// TYPED refusal in the same `{ statusCode, error, code, message }` shape as
// `INVITE_QUOTA_EXCEEDED`, so the frontend branches on `code`.
function inviteAccessDisabledError(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: INVITE_ACCESS_DISABLED_CODE,
    message: 'Invites are paused on your account.',
  });
}

/**
 * PRD-02. How long an approval-minted invite sits on the shelf BEFORE the
 * applicant has been told it exists.
 *
 * A member's invite gets `INVITE_TTL_MS` because the member is standing right
 * there when it is minted and can hand the link over immediately. An approval
 * invite has nobody to hand it over: QueerPulse sends no email, so the moment
 * of approval is known only to the reviewer, and a 7-day clock started there
 * was routinely spent in full before the applicant next opened the status page.
 * The sweeper then reclaimed it and the applicant met an "invite is gone"
 * screen for a decision that had gone their way.
 *
 * So the mint gets the long shelf life, and the SHORT redemption window is
 * started by `startApprovalRedemptionWindow` at the first moment the applicant
 * actually reads the code. The worst-case total exposure of one approval
 * invite is therefore this shelf plus one `INVITE_TTL_MS` window, and an
 * invite nobody ever looks at still lapses on its own.
 */
const APPROVAL_INVITE_SHELF_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Code groups are drawn from an unambiguous uppercase alphabet (no I/O/0/1) so
// codes are easy to read aloud and copy from a link preview. 32 symbols.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Bounds the otherwise-unbounded "my invites" list read.
const DEFAULT_PAGE_SIZE = 20;

// Whole-operation retries if a freshly-minted code collides on insert (23505).
const MAX_CODE_ATTEMPTS = 5;

// Start of the current UTC calendar month — the lower bound of the "invites
// used this month" count. UTC (not local) so the reset instant is deterministic
// across deploy regions.
function currentMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

// Start of the NEXT UTC calendar month — when the allowance resets. Month index
// 12 rolls the year over correctly via Date.UTC normalization (Dec → next Jan).
function nextMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

// The inviter's private note as stored: trimmed, and null for a missing,
// empty or whitespace-only value. Shared by the create and edit paths so both
// store the same shape.
function normalizePrivateNote(
  privateNote: string | null | undefined,
): string | null {
  const trimmedPrivateNote = privateNote?.trim();
  return trimmedPrivateNote ? trimmedPrivateNote : null;
}

export interface PageParams {
  limit?: number;
  offset?: number;
}

// The minimal payload returned by POST /invites. The frontend derives the share
// URL https://queerpulse.com/invite/<code> from `code`.
export interface CreatedInviteView {
  code: string;
  expiresAt: Date;
  status: PublicInviteStatus;
}

@Injectable()
export class InvitesService {
  constructor(
    @InjectRepository(Invite) private readonly invites: Repository<Invite>,
    private readonly usersService: UsersService,
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly recognitionEntitlements: RecognitionEntitlementsService,
    private readonly ambassadorStatus: AmbassadorStatusService,
    private readonly publicCopies: PublicCopiesService,
  ) {}

  async createInvite(
    inviterId: string,
    opts: {
      email?: string | null;
      note?: string | null;
      vouch?: string | null;
      privateNote?: string | null;
    } = {},
  ): Promise<CreatedInviteView> {
    // Empty or whitespace-only notes/vouch are stored as null, not "".
    const trimmedNote = opts.note?.trim();
    const note = trimmedNote ? trimmedNote : null;
    const trimmedVouch = opts.vouch?.trim();
    const vouch = trimmedVouch ? trimmedVouch : null;
    const privateNote = normalizePrivateNote(opts.privateNote);
    const email = opts.email ?? null;
    // ENG-496. The mint skips the erasure suppression list on purpose. It used
    // to refuse a suppressed address with a 409, which turned this route into
    // an oracle: any member could type an address and learn that it once had
    // an account and erased it. No neutral refusal can hide that, because this
    // route has no other email-specific refusal to share a code with (the
    // address shape is checked by the DTO, which the caller can predict), so
    // every refusal here would still mean "suppressed".
    //
    // So a pinned invite to a suppressed address mints like any other and
    // spends a quota slot. It is simply never redeemed: signup still rejects
    // the address with `account_suppressed` (AuthService), which only the
    // erased person themselves ever sees, and to the inviter the link reads as
    // one nobody used before it lapsed.
    const fields = {
      email,
      note,
      vouch,
      privateNote,
      skipQuota: false,
      personal: true,
      ttlMs: INVITE_TTL_MS,
    };

    for (let attempt = 1; ; attempt++) {
      const code = await this.generateUniqueCode();
      try {
        const saved = await this.dataSource.transaction((manager) =>
          this.mintInvite(manager, inviterId, code, fields),
        );
        return this.toCreatedView(saved);
      } catch (err) {
        // A code collision is astronomically unlikely, but the pre-check races
        // with concurrent inserts; retry with a fresh code before surfacing.
        if (isUniqueViolation(err) && attempt < MAX_CODE_ATTEMPTS) {
          continue;
        }
        throw err;
      }
    }
  }

  /**
   * Mints the invite that a join-request approval hands to the applicant, in
   * the CALLER'S transaction so the approval and the invite commit or roll back
   * together (no "approved but no invite" stuck state). Returns the id as well
   * as the code because the caller records it on `join_requests.invite_id`, and
   * the expiry because the review queue prints how long the reviewer has to
   * hand the link over.
   *
   * Also used by `GenesisService` for the one-time founder bootstrap invite,
   * which needs identical semantics (quota-exempt, email-pinned, minted in the
   * caller's transaction). No behaviour here is genesis-specific.
   *
   * Two deliberate differences from `createInvite`:
   *
   * 1. The monthly quota is skipped. This is not the admin spending a personal
   *    invite, and with `INVITE_MONTHLY_QUOTA` defaulting to 5 an admin would
   *    otherwise be unable to clear the queue past their first few approvals of
   *    the month.
   * 2. There is no code-collision retry loop. A 23505 inside someone else's
   *    transaction has already aborted it, so retrying would just issue
   *    statements against a poisoned transaction. `generateUniqueCode` has
   *    already checked the code is free, so a collision here means a concurrent
   *    insert of the same 8-symbol code drawn from a 32-symbol alphabet; it
   *    surfaces as a 500 with the approval rolled back, and the admin retries.
   */
  async createInviteForApproval(
    manager: EntityManager,
    inviterId: string,
    email: string,
  ): Promise<{ id: string; code: string; expiresAt: Date | null }> {
    const saved = await this.mintInvite(
      manager,
      inviterId,
      await this.generateUniqueCode(),
      // personal: false — an approval/bootstrap invite is not the inviter's
      // personal endorsement, so redeeming it must not auto-vouch them.
      {
        email,
        note: null,
        vouch: null,
        privateNote: null,
        skipQuota: true,
        personal: false,
        // The shelf life, not the redemption window. See
        // `APPROVAL_INVITE_SHELF_TTL_MS` and
        // `startApprovalRedemptionWindow`.
        ttlMs: APPROVAL_INVITE_SHELF_TTL_MS,
      },
    );
    return { id: saved.id, code: saved.code, expiresAt: saved.expiresAt };
  }

  /**
   * PRD-02. Starts the SHORT redemption window on an approval invite, at the
   * moment the applicant is first handed its code by their own status lookup.
   *
   * Idempotence is the CALLER'S: `JoinRequestsService.getPublicStatus` latches
   * `join_requests.approval_seen_at` with a conditional `IS NULL` update and
   * only the winning read calls this, so two concurrent reloads cannot each
   * push the deadline out. Nothing here re-checks that, deliberately: a second
   * caller would be a bug in the latch, not something to paper over.
   *
   * Conditional on the row still being `Pending`, which is the only state
   * where a redemption window means anything. A revoked or accepted invite
   * fails the guard and this is a silent no-op. `getPublicStatus` never
   * reaches here for one, since it only hands over a code that resolves as
   * `valid`.
   *
   * The new expiry can be LATER than the shelf date it replaces (an applicant
   * who looks on day 25 of a 30-day shelf gets until day 32). That is the
   * point: the window is the applicant's, and it starts when they are told.
   *
   * Returns the expiry now in force, so the caller can print the deadline in
   * the same response that handed over the code.
   */
  async startApprovalRedemptionWindow(
    inviteId: string,
    now: Date,
  ): Promise<Date> {
    const redemptionExpiry = new Date(now.getTime() + INVITE_TTL_MS);
    await this.invites.update(
      { id: inviteId, status: InviteStatus.Pending },
      { expiresAt: redemptionExpiry },
    );
    return redemptionExpiry;
  }

  private async mintInvite(
    manager: EntityManager,
    inviterId: string,
    code: string,
    fields: {
      email: string | null;
      note: string | null;
      vouch: string | null;
      privateNote: string | null;
      /** Skips the quota check, and with it the invite-access check that runs
       *  inside it. Only admin-side mints (approval, genesis) set this, and
       *  those must go through for a member whose invites are paused. */
      skipQuota: boolean;
      personal: boolean;
      /** How long from now the invite lapses. `INVITE_TTL_MS` for a member's
       *  own invite; the longer shelf life for an approval's. */
      ttlMs: number;
    },
  ): Promise<Invite> {
    // Quota check + insert run under a per-inviter row lock so parallel
    // POST /invites requests serialize and can't each pass the check and
    // blow past the monthly limit.
    if (!fields.skipQuota) {
      await this.assertWithinMonthlyQuota(manager, inviterId);
    }
    const invite = manager.create(Invite, {
      inviterId,
      code,
      // Normalised on write so the stored value is the canonical form the
      // sent-invites list renders and `validateInviteForSignup` compares
      // against. That comparison already lowercases both sides, so casing was
      // never able to defeat the pin; storing it normalised keeps the value the
      // member reads back identical to the one that will be matched, and keeps
      // the same shape as `hashSuppressedEmail` (trim + lowercase).
      email: fields.email ? fields.email.trim().toLowerCase() : null,
      note: fields.note,
      vouch: fields.vouch,
      privateNote: fields.privateNote,
      personal: fields.personal,
      status: InviteStatus.Pending,
      expiresAt: new Date(Date.now() + fields.ttlMs),
    });
    return manager.save(invite);
  }

  private toCreatedView(saved: Invite): CreatedInviteView {
    return {
      code: saved.code,
      expiresAt: saved.expiresAt as Date,
      status: resolveInviteStatus(saved, new Date()),
    };
  }

  // Public, unauthenticated read powering the recipient's invite landing page.
  // Returns only limited, non-sensitive fields (see toPublicInviteView): the
  // inviter's card, note and vouch only for a usable invite (SEC-13).
  async resolveInvite(code: string): Promise<PublicInviteView> {
    const invite = await this.invites.findOne({ where: { code } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    const now = new Date();
    const [inviter, memberCount] = await Promise.all([
      this.usersService.findByIdWithProfile(invite.inviterId),
      this.usersService.countActiveMembers(),
    ]);
    // The ambassador line and the photo ride on the inviter card, which only
    // a usable invite from an active inviter carries, so nothing else asks.
    let isInviterAmbassador = false;
    let inviterAvatarUrl: string | null = null;
    if (
      inviter?.status === UserStatus.Active &&
      resolveInviteStatus(invite, now) === 'valid'
    ) {
      [isInviterAmbassador, inviterAvatarUrl] = await Promise.all([
        this.ambassadorStatus.isVisibleAmbassador(inviter.id),
        this.publicInviterAvatarUrl(invite, inviter),
      ]);
    }
    return toPublicInviteView(
      invite,
      inviter,
      memberCount,
      now,
      isInviterAmbassador,
      inviterAvatarUrl,
    );
  }

  /**
   * Members-only images: the invite link is read signed out, so the
   * inviter's photo goes out as a public copy (`invite-inviter-avatar`, keyed
   * by the inviter and this invite), served only while this link still shows
   * the inviter card. Null while the inviter hides their photo ("Show your
   * photo" off, the `toVisibleAvatarUrl` gate) or has none. Best effort: a
   * failed copy answers null and the card shows initials.
   */
  private async publicInviterAvatarUrl(
    invite: Invite,
    inviter: User,
  ): Promise<string | null> {
    const shownAvatar = shownAvatarValue(inviter.profile);
    if (!shownAvatar) return null;
    const publicAvatarValue = await this.publicCopies.publicValueFor(
      {
        surface: PublicCopySurface.InviteInviterAvatar,
        userId: inviter.id,
        targetRef: invite.id,
      },
      shownAvatar,
    );
    return toImageUrl(publicAvatarValue);
  }

  // Returns a mapped view (never raw entities): whitelisted fields only, plus a
  // freshly-computed status so a not-yet-swept expiry reads as 'expired'. For
  // any 'used' invite the redeemer (acceptedBy) is batch-loaded WITH profile in
  // a single query — never per-row — and mapped to public fields only.
  //
  // `status` narrows the page to one computed status (a filter tab). The same
  // `now` drives both the filter and the mapped status, so every returned row
  // reads as the tab it was fetched for.
  async listMyInvites(
    inviterId: string,
    page?: PageParams,
    status?: PublicInviteStatus,
  ): Promise<MyInviteView[]> {
    const now = new Date();
    const invites = await this.invites.find({
      where: this.myInvitesWhere(inviterId, status, now),
      order: { createdAt: 'DESC' },
      take: page?.limit ?? DEFAULT_PAGE_SIZE,
      skip: page?.offset ?? 0,
    });
    // Collect the redeemer ids for accepted invites and resolve them in one
    // `IN (...)` query, then index by id so the map below is O(1) per row.
    const acceptedByIds = Array.from(
      new Set(
        invites
          .filter((invite) => invite.status === InviteStatus.Accepted)
          .map((invite) => invite.acceptedBy)
          .filter((id): id is string => id !== null),
      ),
    );
    const acceptedByUsers =
      await this.usersService.findByIdsWithProfile(acceptedByIds);
    const usersById = new Map(acceptedByUsers.map((user) => [user.id, user]));
    return invites.map((invite) =>
      toMyInviteView(
        invite,
        now,
        invite.acceptedBy ? usersById.get(invite.acceptedBy) : null,
      ),
    );
  }

  // The true per-tab totals for the member's invite list. Each count runs on
  // the same where clause its tab's list uses, so a tab's number always agrees
  // with the rows it pages through. A row is always exactly one of the four
  // computed statuses, so `all` is their sum.
  async countMyInvites(inviterId: string): Promise<MyInviteCountsView> {
    const now = new Date();
    const countFor = (status: PublicInviteStatus) =>
      this.invites.count({
        where: this.myInvitesWhere(inviterId, status, now),
      });
    const [valid, used, expired, revoked] = await Promise.all([
      countFor('valid'),
      countFor('used'),
      countFor('expired'),
      countFor('revoked'),
    ]);
    return {
      all: valid + used + expired + revoked,
      valid,
      used,
      expired,
      revoked,
    };
  }

  // The `where` for one computed status of the inviter's own invites, mirroring
  // `resolveInviteStatus` exactly: the explicit terminal DB states map straight
  // across, and only a still-pending invite is checked against `expiresAt`
  // (a null expiry never lapses). `undefined` matches every invite.
  private myInvitesWhere(
    inviterId: string,
    status: PublicInviteStatus | undefined,
    now: Date,
  ): FindOptionsWhere<Invite> | FindOptionsWhere<Invite>[] {
    switch (status) {
      case undefined:
        return { inviterId };
      case 'valid':
        return {
          inviterId,
          status: InviteStatus.Pending,
          expiresAt: Or(IsNull(), MoreThan(now)),
        };
      case 'expired':
        return [
          { inviterId, status: InviteStatus.Expired },
          {
            inviterId,
            status: InviteStatus.Pending,
            expiresAt: LessThanOrEqual(now),
          },
        ];
      case 'used':
        return { inviterId, status: InviteStatus.Accepted };
      case 'revoked':
        return { inviterId, status: InviteStatus.Revoked };
    }
  }

  /**
   * Cancel one of the inviter's own still-pending invites, addressed by its
   * `code` (the identifier the inviter's own invite list, `listMyInvites`,
   * exposes — that view deliberately omits internal ids). Sets the status to
   * `Revoked` so the shared link stops working: a Revoked invite fails
   * `validateInviteForSignup`'s `status !== Pending` check at redemption, and
   * the recipient's landing page resolves it as 'revoked'.
   *
   * Ownership + terminal-state guards, all returning a mapped view (never the
   * raw entity):
   *  - 404 if no invite with that code exists FOR THIS MEMBER. The lookup is
   *    scoped to `{ code, inviterId }` so "not yours" and "does not exist" are
   *    the same response. Answering 403 for someone else's code confirmed it
   *    exists, which is the enumeration this route's contract said it refused
   *    to do;
   *  - 409 if it was already accepted (redeemed — nothing to cancel) or is
   *    already expired (a terminal state a revoke can't meaningfully change);
   *  - already-revoked is an idempotent no-op: returns the current view.
   *
   * The write is a conditional `status = Pending` update (mirroring
   * `claimInvite`'s single-consume guard) so a redemption racing the revoke
   * can't both win — the loser sees `affected === 0` and re-reads the true
   * terminal state to report.
   */
  async revokeInvite(inviterId: string, code: string): Promise<MyInviteView> {
    const now = new Date();
    const invite = await this.invites.findOne({ where: { code, inviterId } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    if (invite.status === InviteStatus.Accepted) {
      throw new ConflictException(
        'This invite has already been accepted and can’t be revoked.',
      );
    }
    if (invite.status === InviteStatus.Revoked) {
      // Idempotent: revoking an already-revoked invite is a no-op.
      return toMyInviteView(invite, now);
    }
    if (invite.status === InviteStatus.Expired) {
      throw new ConflictException(
        'This invite has already expired, so there’s nothing to revoke.',
      );
    }

    const result = await this.invites.update(
      { id: invite.id, inviterId, status: InviteStatus.Pending },
      { status: InviteStatus.Revoked },
    );
    if (result.affected !== 1) {
      // Lost a race with a redemption (or a concurrent revoke) that flipped the
      // status out from under us — re-read to report the real terminal state.
      const current = await this.invites.findOne({ where: { id: invite.id } });
      if (!current) {
        throw new NotFoundException('Invite not found');
      }
      if (current.status === InviteStatus.Revoked) {
        return toMyInviteView(current, now);
      }
      if (current.status === InviteStatus.Accepted) {
        throw new ConflictException(
          'This invite has already been accepted and can’t be revoked.',
        );
      }
      throw new ConflictException('Only a pending invite can be revoked.');
    }

    const revoked = await this.invites.findOne({ where: { id: invite.id } });
    // The conditional update just succeeded, so the row is present; the
    // non-null assertion documents that invariant for the type checker. A
    // revoked invite is never 'used', so acceptedBy is always null here.
    return toMyInviteView(revoked!, now);
  }

  /**
   * Re-mint one of the inviter's OWN invites that has lapsed, addressed by its
   * `code`. Refreshes the SAME row — resets `expires_at` to now + INVITE_TTL and
   * flips the status back to Pending — so the original share link works again.
   *
   * Deliberately quota-NEUTRAL: this is the same invitation, not a new one. The
   * monthly quota counts every invite created since the UTC month start
   * regardless of status (see `assertWithinMonthlyQuota`), and this reuses the
   * existing row (createdAt unchanged), so no new slot is consumed and none is
   * reclaimed — it stays counted exactly once, in the month it was first minted.
   *
   * Only an EXPIRED invite is resendable. Guards, all returning a mapped view:
   *  - 403 `INVITE_ACCESS_DISABLED` while an admin has paused the member's
   *    invites, checked before the code lookup;
   *  - 404 if no invite with that code exists FOR THIS MEMBER (the lookup is
   *    scoped to `{ code, inviterId }`, so another member's code is
   *    indistinguishable from a code that does not exist);
   *  - 409 if it was accepted (redeemed — resending would re-open a used invite),
   *    revoked (a revoke is deliberate and stays revoked), or still valid
   *    (nothing to resend yet).
   *
   * The write is a conditional update guarded on the row still being resendable
   * (status IN pending/expired). A pending row can be past its `expires_at` but
   * not yet swept — it resolves to 'expired' and is resendable; a redemption
   * racing the resend flips it to Accepted, the loser sees `affected === 0` and
   * re-reads the true terminal state to report (mirrors `revokeInvite`).
   */
  async resendInvite(inviterId: string, code: string): Promise<MyInviteView> {
    // A paused member cannot bring a lapsed invite back either. Checked here
    // and never in `refreshExpiredInvite`, which also serves the admin reissue
    // and the applicant's own refresh of an approval invite.
    const inviter = await this.usersService.findById(inviterId);
    if (inviter?.hasInviteAccess === false) {
      throw inviteAccessDisabledError();
    }
    const now = new Date();
    const invite = await this.invites.findOne({ where: { code, inviterId } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    const refreshed = await this.refreshExpiredInvite(invite, now);
    // Just-refreshed to Pending with a future expiry, so it resolves to 'valid'
    // and is never 'used' — acceptedBy is null.
    return toMyInviteView(refreshed, now);
  }

  /**
   * Set or clear the inviter's own private note on one of their invites,
   * addressed by its `code`. The note is the inviter's label for who the
   * invite is for, so it can change on every status (valid, used, expired,
   * revoked) and changes nothing else about the invite.
   *
   * 404 if no invite with that code exists FOR THIS MEMBER, with the same
   * message `revokeInvite` uses, so the route reveals nothing about other
   * members' codes. Blank or whitespace-only input is stored as null.
   *
   * Only the one column is written. For a 'used' invite the redeemer is loaded
   * with profile (the single-row form of `listMyInvites`' batch lookup), so the
   * returned row still carries `acceptedBy`.
   */
  async updatePrivateNote(
    inviterId: string,
    code: string,
    privateNote: string | null,
  ): Promise<MyInviteView> {
    const invite = await this.invites.findOne({ where: { code, inviterId } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    const storedPrivateNote = normalizePrivateNote(privateNote);
    await this.invites.update(
      { id: invite.id, inviterId },
      { privateNote: storedPrivateNote },
    );
    invite.privateNote = storedPrivateNote;
    const acceptedByUser =
      invite.status === InviteStatus.Accepted && invite.acceptedBy
        ? await this.usersService.findByIdWithProfile(invite.acceptedBy)
        : null;
    return toMyInviteView(invite, new Date(), acceptedByUser);
  }

  /**
   * Re-mint an approval-minted invite ADDRESSED BY ITS ROW ID, with no
   * ownership scoping — the admin counterpart to `resendInvite`.
   *
   * It exists because `resendInvite` is scoped to `{ code, inviterId }`, and
   * `createInviteForApproval` records the APPROVING reviewer as the inviter.
   * A second moderator picking up "what happened to this applicant?" therefore
   * had no way at all to revive a lapsed approval invite: their resend would
   * 404, indistinguishable from a code that never existed. Same asymmetry, and
   * the same answer, as `AdminInvitesService.revoke` next door.
   *
   * Deliberately NOT exposed on a route of its own: the only caller is
   * `JoinRequestsService.reissueInvite`, which reaches it through the
   * moderator/admin-guarded join-request queue and has already established that
   * this invite belongs to an approved request. Guards, statuses and the
   * conditional write are `resendInvite`'s, shared verbatim through
   * `refreshExpiredInvite`.
   */
  async reissueApprovalInvite(inviteId: string): Promise<Invite> {
    const now = new Date();
    const invite = await this.invites.findOne({ where: { id: inviteId } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    return this.refreshExpiredInvite(invite, now);
  }

  /**
   * The shared body of both re-mint paths: assert the invite is EXPIRED (the
   * only resendable state), reset `expires_at` to now + INVITE_TTL, flip the
   * status back to Pending, and return the re-read row.
   *
   * Ownership is the CALLER'S business — by the time a row reaches here it has
   * already been fetched by whatever key that caller is entitled to use.
   *
   * Guards, all surfacing as HTTP:
   *  - 409 if it was accepted (redeemed — resending would re-open a used
   *    invite), revoked (a revoke is deliberate and stays revoked), or still
   *    valid (nothing to resend yet).
   *
   * The write is a conditional update guarded on the row still being resendable
   * (status IN pending/expired). A pending row can be past its `expires_at` but
   * not yet swept — it resolves to 'expired' and is resendable; a redemption
   * racing the resend flips it to Accepted, the loser sees `affected === 0` and
   * re-reads the true terminal state to report (mirrors `revokeInvite`).
   */
  private async refreshExpiredInvite(
    invite: Invite,
    now: Date,
  ): Promise<Invite> {
    const status = resolveInviteStatus(invite, now);
    if (status === 'used') {
      throw new ConflictException(
        'This invite has already been accepted, so it can’t be resent.',
      );
    }
    if (status === 'revoked') {
      throw new ConflictException(
        'This invite was revoked. Create a new invite instead.',
      );
    }
    if (status !== 'expired') {
      // Still valid — the existing link works, nothing to resend.
      throw new ConflictException(
        'This invite is still active, so there’s nothing to resend.',
      );
    }

    const refreshedExpiry = new Date(now.getTime() + INVITE_TTL_MS);
    const result = await this.invites.update(
      // Resendable == not yet in a terminal accepted/revoked state. A lazily
      // unexpired row is still `Pending` in the DB; a swept one is `Expired`.
      {
        id: invite.id,
        status: In([InviteStatus.Pending, InviteStatus.Expired]),
      },
      { status: InviteStatus.Pending, expiresAt: refreshedExpiry },
    );
    if (result.affected !== 1) {
      // Lost a race with a redemption that claimed the invite between our read
      // and the update — re-read to report the real terminal state.
      const current = await this.invites.findOne({ where: { id: invite.id } });
      if (!current) {
        throw new NotFoundException('Invite not found');
      }
      if (current.status === InviteStatus.Accepted) {
        throw new ConflictException(
          'This invite has already been accepted, so it can’t be resent.',
        );
      }
      throw new ConflictException(
        'This invite could not be resent. Please try again.',
      );
    }

    const resent = await this.invites.findOne({ where: { id: invite.id } });
    if (!resent) {
      throw new NotFoundException('Invite not found');
    }
    return resent;
  }

  // Read-only quota snapshot for the compose page's "N invites available this
  // month" panel. Deliberately takes NO row lock (unlike enforcement) — a stale
  // read here at worst shows a number one off for a moment, and the real POST
  // still serializes through the locked check. Reuses resolveMonthlyLimit +
  // currentMonthStart (and the same recognition bonus) so the displayed number
  // matches the enforced one.
  async getQuota(inviterId: string): Promise<InviteQuotaView> {
    const now = new Date();
    const [inviter, used, memberCount, levelBonus, ambassadorBonus] =
      await Promise.all([
        this.usersService.findById(inviterId),
        this.invites.count({
          where: {
            inviterId,
            createdAt: MoreThanOrEqual(currentMonthStart(now)),
          },
        }),
        this.usersService.countActiveMembers(),
        this.recognitionEntitlements.getInviteQuotaBonus(inviterId),
        this.ambassadorStatus.getInviteBonus(inviterId),
      ]);
    const limit = this.resolveMonthlyLimit(
      inviter,
      levelBonus,
      ambassadorBonus,
    );
    const hasInviteAccess = inviter?.hasInviteAccess ?? true;
    return toInviteQuotaView(
      limit,
      used,
      nextMonthStart(now),
      memberCount,
      hasInviteAccess,
    );
  }

  /**
   * Validate an invite for a *new* Google sign-up, inside the caller's
   * transaction. Returns the inviteId + inviterId so the caller can create the
   * member (with invitedBy) and then claim the invite. Does NOT claim here —
   * the claim needs the new user's id for acceptedBy (see claimInvite).
   *
   * Also returns `personal` and `vouch` so the caller can auto-vouch the
   * inviter for the new member on personal invites, carrying the inviter's
   * "why I'm inviting you" note onto the vouch.
   */
  async validateInviteForSignup(
    manager: EntityManager,
    code: string,
    email: string,
  ): Promise<{
    inviteId: string;
    inviterId: string;
    personal: boolean;
    vouch: string | null;
  }> {
    const repo = manager.getRepository(Invite);
    const invite = await repo.findOne({ where: { code } });
    if (!invite || invite.status !== InviteStatus.Pending) {
      throw new SignupRejectedError('invite_invalid');
    }
    if (invite.expiresAt && invite.expiresAt.getTime() < Date.now()) {
      // Persist the Expired marking on the non-transactional repo so it
      // survives the rollback triggered by the throw below (the caller runs
      // this inside a transaction it will roll back).
      // Conditional on status so we only expire a still-pending invite.
      await this.invites.update(
        { id: invite.id, status: InviteStatus.Pending },
        { status: InviteStatus.Expired },
      );
      throw new SignupRejectedError('invite_invalid');
    }
    if (invite.email && invite.email.toLowerCase() !== email.toLowerCase()) {
      // Distinct reason: the invite was pinned to a different address than the
      // one this Google account signs in with (see SignupRejectedError).
      throw new SignupRejectedError('invite_email_mismatch');
    }
    const inviter = await this.usersService.findById(invite.inviterId);
    if (!inviter || inviter.status !== UserStatus.Active) {
      // Distinct reason: the code is well-formed and unredeemed, but the member
      // who sent it is no longer active, so redeeming it can't create the
      // inviter→member vouch/connection the invite promises.
      throw new SignupRejectedError('invite_inviter_inactive');
    }
    return {
      inviteId: invite.id,
      inviterId: invite.inviterId,
      personal: invite.personal,
      vouch: invite.vouch,
    };
  }

  /**
   * Atomically claim a pending invite for the newly-created member. The
   * conditional update is the single-consume guard: a concurrent sign-up that
   * loses the race sees affected === 0 and is rejected instead of double-consuming.
   */
  async claimInvite(
    manager: EntityManager,
    inviteId: string,
    acceptedBy: string,
  ): Promise<void> {
    const claim = await manager
      .getRepository(Invite)
      .update(
        { id: inviteId, status: InviteStatus.Pending },
        { status: InviteStatus.Accepted, acceptedBy, usedAt: new Date() },
      );
    if (claim.affected !== 1) {
      throw new SignupRejectedError('invite_invalid');
    }
  }

  /**
   * The member's monthly invite limit.
   *
   * PRECEDENCE, highest first:
   *   1. the per-user `inviteMonthlyQuota` override, which an admin set
   *      deliberately for this one member and which therefore still wins
   *      outright, bonus included;
   *   2. the configured base (INVITE_MONTHLY_QUOTA, default
   *      `DEFAULT_INVITE_MONTHLY_QUOTA`) plus `levelBonus`, the recognition
   *      perk the member has unlocked AND claimed, plus `ambassadorBonus`,
   *      the flat allowance an active ambassador grant adds.
   *
   * `levelBonus` comes from `RecognitionEntitlementsService`, which reads it
   * out of `INVITE_QUOTA_BONUS_BY_LEVEL` — the same constant the perks page
   * renders its copy from. Before SUS-04 this method took no recognition input
   * at all while the perks catalogue advertised "your allowance increases from
   * 1 to 2", so the advertised number was fiction in both directions.
   *
   * `ambassadorBonus` comes from `AmbassadorStatusService.getInviteBonus`,
   * which is `AMBASSADOR_INVITE_BONUS` for an active grant and 0 otherwise. It
   * applies regardless of whether the ambassador's tag is visible: the tag
   * gates only who sees the badge.
   *
   * Shared by the enforcement path (assertWithinMonthlyQuota) and the read path
   * (getQuota) so the number shown and the number enforced never drift.
   */
  private resolveMonthlyLimit(
    inviter: User | null,
    levelBonus: number,
    ambassadorBonus: number,
  ): number {
    return resolveMonthlyInviteLimit({
      inviteQuotaOverride: inviter?.inviteMonthlyQuota ?? null,
      base: this.config.get<number>(
        'app.inviteMonthlyQuota',
        DEFAULT_INVITE_MONTHLY_QUOTA,
      ),
      levelBonus,
      ambassadorBonus,
    });
  }

  // Enforces "N invites per calendar month". Counts every invite the member
  // created since the start of the current UTC month regardless of status, so
  // revoking or letting one expire can't reclaim a slot. Runs inside the
  // caller's transaction and takes a write lock on the inviter row so parallel
  // POST /invites requests serialize through the check.
  private async assertWithinMonthlyQuota(
    manager: EntityManager,
    inviterId: string,
  ): Promise<void> {
    // Read the recognition and ambassador bonuses BEFORE taking the lock: they
    // touch only the recognition and ambassador tables, nothing in this
    // transaction writes them, and doing it first keeps the inviter row locked
    // for as short a time as possible.
    const [levelBonus, ambassadorBonus] = await Promise.all([
      this.recognitionEntitlements.getInviteQuotaBonus(inviterId),
      this.ambassadorStatus.getInviteBonus(inviterId),
    ]);
    // Lock the inviter's row for the duration of the transaction. See
    // `resolveMonthlyLimit` for how the per-user override, the configured
    // base, the recognition bonus, and the ambassador bonus combine.
    const inviter = await manager.getRepository(User).findOne({
      where: { id: inviterId },
      lock: { mode: 'pessimistic_write' },
    });
    // Paused invite access refuses before the quota is even counted. Only an
    // explicit false refuses, so a missing inviter row falls through as before.
    if (inviter?.hasInviteAccess === false) {
      throw inviteAccessDisabledError();
    }
    const limit = this.resolveMonthlyLimit(
      inviter,
      levelBonus,
      ambassadorBonus,
    );
    const now = new Date();
    const monthStart = currentMonthStart(now);
    const used = await manager.count(Invite, {
      where: { inviterId, createdAt: MoreThanOrEqual(monthStart) },
    });
    if (used >= limit) {
      // TYPED refusal, matching the shape `JoinRequestsService` already uses for
      // its `UNDER_18` rejection: `{ statusCode, error, code, message }`. The
      // frontend used to branch on a regex against the English sentence below
      // (`isInviteQuotaError`), which breaks the moment this copy is reworded or
      // localized. `code` is the contract now; `message` is a human fallback.
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'INVITE_QUOTA_EXCEEDED',
        message: 'Monthly invite limit reached. Try again next month.',
      });
    }
  }

  private generateCode(): string {
    const group = (): string => {
      const bytes = randomBytes(4);
      let out = '';
      for (let i = 0; i < bytes.length; i++) {
        const byteValue = bytes[i];
        if (byteValue === undefined) continue;
        out += CODE_ALPHABET[byteValue % CODE_ALPHABET.length] ?? '';
      }
      return out;
    };
    return `QP-${group()}-${group()}`;
  }

  private async generateUniqueCode(): Promise<string> {
    let code = this.generateCode();
    while (await this.invites.exists({ where: { code } })) {
      code = this.generateCode();
    }
    return code;
  }
}
