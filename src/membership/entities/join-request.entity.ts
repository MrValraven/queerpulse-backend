/**
 * PLATFORM-LEVEL join request: a stranger with no account asking to join
 * QueerPulse itself, reviewed by the mod queue and (on approval) turned into
 * an invite. Do not confuse this with the COMMUNITY-LEVEL join request in
 * `src/communities/entities/community-join-request.entity.ts`
 * (`CommunityJoinRequest`), which is an existing member asking to join one
 * gated community. Named `PlatformJoinRequest`/`PlatformJoinRequestStatus`
 * (rather than the bare `JoinRequest`/`JoinRequestStatus` this module used to
 * export) precisely so the two can never collide if some future file needs
 * both. Otherwise unrelated: different tables (`join_requests` vs
 * `community_join_requests`), different controllers/services, no shared code.
 */
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { QueueAssignmentColumns } from '../../common/queue-assignment.columns';

export enum PlatformJoinRequestStatus {
  Pending = 'pending',
  Approved = 'approved',
  Declined = 'declined',
  Waitlisted = 'waitlisted',
  /**
   * SEC-157. A pending request whose address nobody proved (`emailVerifiedAt`
   * NULL), closed by `JoinRequestsService.submit` when the address's real
   * owner filed through the email-code flow. Terminal: no review acts on it.
   * Added by `AddJoinRequestEmailVerifiedAt1841510000000`.
   */
  Superseded = 'superseded',
}

/**
 * A request to join from someone who has NO account. There is deliberately no
 * `userId` and no relation to `users`: the applicant is a stranger until an
 * admin approves them and the resulting invite is redeemed through Google
 * sign-up. See `PublicJoinRequests1782800730000`.
 */
// Backs `list()`: it filters on `status` and keyset-paginates on `created_at`,
// and neither column carried an index. Created by
// `AddJoinRequestEmailStatusIndexes1793500100000`, which also adds the
// `lower("email"), "status"` expression index the public submit path needs —
// that one has no decorator form (TypeORM cannot express a function index).
@Index('IDX_join_requests_status_created_at', ['status', 'createdAt'])
// OPS-04: backs the queue's "Assigned to me" filter (`list`'s `assignedTo`
// narrowing), a plain equality on this column. Named here rather than on the
// shared `QueueAssignmentColumns` base because a Postgres index name is
// global and one declared on the base would collide across every table that
// extends it.
@Index('IDX_join_requests_assigned_staff_id', ['assignedStaffId'])
@Entity('join_requests')
export class PlatformJoinRequest extends QueueAssignmentColumns {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar' })
  name!: string;

  /**
   * Stored trimmed + lowercased by the service. The open-request uniqueness
   * index (`UQ_join_requests_pending_email`) is on `lower(email)`, so casing
   * can never be used to queue a second open request.
   */
  @Column({ type: 'varchar' })
  email!: string;

  @Column({ type: 'varchar', nullable: true })
  city!: string | null;

  @Column({ type: 'text' })
  message!: string;

  /**
   * The email of a member already here who can vouch for the applicant, as a
   * structured, matchable field — previously this was only ever prose folded
   * into `message`, which meant a reviewer had to read the whole message to
   * find it and nothing could match it against a real member. Nullable: most
   * applicants have nobody to name.
   */
  @Column({ type: 'varchar', length: 254, nullable: true })
  mutualMemberEmail!: string | null;

  /**
   * Set only when `mutualMemberEmail` matched an ACTIVE member at submit
   * time. Null when no reference was supplied, or when the supplied email
   * didn't match anyone active. ON DELETE SET NULL: the reference is
   * corroborating context, not something worth blocking a user deletion
   * over.
   */
  @Index('IDX_join_requests_reference_user_id')
  @Column({ type: 'uuid', nullable: true })
  referenceUserId!: string | null;

  /**
   * Which frontend entry point the applicant came through — the CTA that sent
   * them to the invite request form (e.g. `homepage_hero`, `skills`,
   * `sign_in`). A stable key owned by the frontend catalogue, not a URL, so the
   * admin queue can show "came from …" without the backend knowing the route
   * map. Nullable: legacy rows predate the column, and someone who opens the
   * request page directly has no originating CTA.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  source!: string | null;

  /**
   * Where the applicant says they heard about QueerPulse, as free text in
   * their own words. Self-reported, so the queue shows it as context for a
   * reviewer and nothing reads it as verified attribution (that is `source`).
   * Required by `CreateMembershipJoinRequestDto` from now on; nullable only
   * because rows submitted before this column existed carry no answer.
   */
  @Column({ type: 'varchar', length: 200, nullable: true })
  heardFrom!: string | null;

  /**
   * An optional social profile the applicant chose to share: a handle or a
   * link, as typed. Self-reported context for a reviewer checking someone
   * nobody here knows yet. STAFF-ONLY: the public status view, the submit
   * response and anything else applicant-facing map their fields explicitly
   * and leave it out. Null when they shared none, and on every row older than
   * `AddJoinRequestSocialProfile1830500000000`.
   */
  @Column({ type: 'varchar', length: 200, nullable: true })
  socialProfile!: string | null;

  @Column({
    type: 'enum',
    enum: PlatformJoinRequestStatus,
    enumName: 'join_requests_status_enum',
    default: PlatformJoinRequestStatus.Pending,
  })
  status!: PlatformJoinRequestStatus;

  /** 18+ self-attestation, mirroring `User.ageAttestedAt` (Terms §eligibility). */
  @Column({ type: 'timestamptz' })
  ageAttestedAt!: Date;

  /** Terms revision the attestation was made against, e.g. "2.4". */
  @Column({ type: 'varchar', length: 32 })
  termsVersion!: string;

  @Index('IDX_join_requests_reviewed_by')
  @Column({ type: 'uuid', nullable: true })
  reviewedBy!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  reviewedAt!: Date | null;

  /**
   * Closed-set reason key the reviewer picked when declining (e.g.
   * `spam_pattern`, `underage`, `implausible`, `safety_concern`, `other`). The
   * catalogue lives on the frontend (mirrors `source`); this column is
   * length-capped, not enum-validated, so the set can grow without a backend
   * deploy. Null for approvals, waitlists, and legacy declines that predate
   * this column.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  declineReason!: string | null;

  /**
   * Closed-set reason key the reviewer picked when approving (e.g.
   * `member_vouched`, `clear_request`, `known_to_team`, `partner_or_event`,
   * `other`), the approval-side twin of `declineReason`. The catalogue lives on
   * the frontend and this column is only length-capped, so the set can grow
   * without a backend deploy. STAFF-ONLY and never applicant-facing. Null for
   * every other status and for approvals that predate
   * `AddJoinRequestApprovalReason1828400000000`.
   */
  @Column({ type: 'varchar', length: 64, nullable: true })
  approvalReason!: string | null;

  /**
   * STAFF-ONLY free-text note the reviewer wrote when approving with
   * `approvalReason` `other`, the context the closed-set key cannot carry.
   * Required on those approvals and stored as plain text (markup stripped,
   * trimmed). NEVER applicant-facing. Null for every other reason and status,
   * and for approvals that predate `AddJoinRequestApprovalNote1830600000000`.
   */
  @Column({ type: 'text', nullable: true })
  approvalNote!: string | null;

  /**
   * STAFF-ONLY free-text note on a DECLINED request: the context a closed-set
   * `declineReason` key cannot carry, kept for whichever reviewer meets this
   * applicant next. One editable note per request, written only through
   * `JoinRequestsService.updateInternalNote`, which refuses any status but
   * Declined and stores plain text (markup stripped, trimmed, NULL for blank).
   *
   * NEVER applicant-facing. The public status view and the member data export
   * map their columns explicitly and leave this out, and anything new that
   * serialises this row to a non-staff audience must do the same. Added by
   * `AddJoinRequestInternalNote1828100000000`.
   */
  @Column({ type: 'text', nullable: true })
  internalNote!: string | null;

  /** When `internalNote` was last written. Null whenever the note is. */
  @Column({ type: 'timestamptz', nullable: true })
  internalNoteUpdatedAt!: Date | null;

  /**
   * The staff member who last wrote `internalNote`. Null whenever the note is,
   * and after that staff member's erasure: the FK is ON DELETE SET NULL, the
   * same shape as `reviewedBy`, so the note itself survives them.
   */
  @Index('IDX_join_requests_internal_note_updated_by')
  @Column({ type: 'uuid', nullable: true })
  internalNoteUpdatedBy!: string | null;

  /**
   * The invite minted by the approval, bound to `email`. Null while pending and
   * for declined requests. The FK is ON DELETE SET NULL so purging an invite
   * never erases the record that the approval happened.
   */
  @Index('IDX_join_requests_invite_id')
  @Column({ type: 'uuid', nullable: true })
  inviteId!: string | null;

  /**
   * SHA-256 (hex) of the opaque status token minted at submit time, which is
   * what `GET /join-requests/status?token=...` resolves.
   *
   * HASHED, never stored in the clear, for the same reason refresh tokens are
   * (`AuthService.hashToken`): the plaintext is a bearer credential for a
   * public, unauthenticated read, so a leaked database dump must not hand an
   * attacker a working set of lookup tokens. The plaintext exists exactly once,
   * in the 201 body of `POST /join-requests`, and is never recoverable
   * afterwards — the platform sends the applicant no email, so it cannot be
   * re-delivered.
   *
   * Nullable: every row written before this column existed has no token, and
   * those applicants simply have no status page. A unique index
   * (`UQ_join_requests_status_token_hash`) guarantees one token resolves to at
   * most one request; Postgres does not treat NULLs as equal, so the legacy
   * rows do not collide with each other.
   */
  @Index('UQ_join_requests_status_token_hash', { unique: true })
  @Column({ type: 'varchar', length: 64, nullable: true })
  statusTokenHash!: string | null;

  /**
   * PRD-02. The first moment the APPLICANT's own status lookup handed them the
   * invite code an approval minted. Null until then, including for every row
   * approved before this column existed.
   *
   * It exists because the approval invite's redemption window cannot honestly
   * start at approval: QueerPulse sends no email, so approval is a moment only
   * the reviewer knows about. `createInviteForApproval` mints with a long
   * SHELF life instead, and the first status read that hands the code over
   * latches this column and re-pins `invites.expires_at` to the short
   * redemption window, counted from here. The latch is a conditional
   * `approval_seen_at IS NULL` update, so two concurrent reloads start the
   * window exactly once.
   */
  @Column({ type: 'timestamptz', nullable: true })
  approvalSeenAt!: Date | null;

  /**
   * How many times the applicant has revived their own lapsed approval invite
   * from the status page (`POST /join-requests/status/invite/refresh`).
   *
   * Bounded by `MAX_SELF_SERVE_INVITE_REFRESHES` in `JoinRequestsService`: the
   * status token is a bearer credential with no second factor behind it, so an
   * approval must not be renewable from it forever. A moderator's
   * `POST /admin/join-requests/:id/invite/reissue` deliberately does NOT touch
   * this counter. That path has a human decision behind it.
   */
  @Column({ type: 'integer', default: 0 })
  inviteRefreshCount!: number;

  /**
   * How many welcome emails a reviewer sent for this request through
   * `POST /admin/join-requests/:id/invite/email`. STAFF-ONLY: the public
   * status view, the submit response and the member data export map their
   * fields explicitly and leave it out.
   *
   * Counts only the sends Resend accepted, so a refused or failed attempt
   * leaves it as it was. A reissue of the invite keeps the count. The send
   * path folds the value into the Resend idempotency key and bumps it with a
   * conditional `welcome_email_send_count = :countReadAtStart` update, so two
   * concurrent clicks count one email. 0 on every row older than
   * `AddJoinRequestWelcomeEmailSends1838800000000`.
   */
  @Column({ type: 'integer', default: 0 })
  welcomeEmailSendCount!: number;

  /**
   * STAFF-ONLY. When the latest counted welcome email went out, set by the
   * same update that bumps `welcomeEmailSendCount`. A reissue keeps it. Null
   * until the first accepted send, and on every row older than
   * `AddJoinRequestWelcomeEmailSends1838800000000`.
   */
  @Column({ type: 'timestamptz', nullable: true })
  welcomeEmailLastSentAt!: Date | null;

  /**
   * SEC-157. When the applicant proved they hold `email` by typing the code
   * `POST /auth/email-code/join-request/verify` sent to it (SEC-10). Stamped
   * by `JoinRequestsService.submit`, whose one caller is that verify route.
   *
   * NULL means NOBODY PROVED THE ADDRESS: every row filed before the email-code
   * flow existed carries NULL (`AddJoinRequestEmailVerifiedAt1841510000000`).
   * Such a row can sit in the queue, but it can never block the real owner (a
   * verified filing for the same address supersedes a pending one, and an
   * unverified decline starts no cooldown) and it can never receive a welcome
   * email (`WelcomeInviteService` refuses with `email_not_verified`).
   * STAFF-ONLY as a flag: the admin view shows `emailVerified`, and no
   * applicant-facing view carries it.
   */
  @Column({ type: 'timestamptz', nullable: true })
  emailVerifiedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
