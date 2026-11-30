import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  OneToOne,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from './user.entity';
import { OpenToEntry } from '../../profiles/open-to';
import { MemberPhotoFraming } from '../../profiles/member-photo-framing';

export enum ProfileVisibility {
  Open = 'open',
  Network = 'network',
  Private = 'private',
}

@Entity('profiles')
export class Profile {
  // user_id is BOTH the primary key and the FK to users (1:1).
  @PrimaryColumn({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @OneToOne(() => User, (user) => user.profile, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user!: User;

  @Column({ type: 'varchar', unique: true })
  slug!: string;

  // Indexed for AdminMembersService.list's default roster sort
  // (`.orderBy('profile.firstName', 'ASC')`) — see
  // AddAdminMemberIndexes1787600200000.
  @Index('IDX_profiles_first_name')
  @Column({ type: 'varchar' })
  firstName!: string;

  @Column({ type: 'varchar' })
  lastName!: string;

  @Column({ type: 'varchar', nullable: true })
  pronouns!: string | null;

  @Column({ type: 'varchar', nullable: true })
  pronunciation!: string | null;

  @Column({ type: 'varchar', nullable: true })
  tagline!: string | null;

  @Column({ type: 'text', nullable: true })
  bio!: string | null;

  @Column({ type: 'text', nullable: true })
  bioPt!: string | null;

  @Column({ type: 'varchar', nullable: true })
  location!: string | null;

  @Column({ type: 'varchar', nullable: true })
  avatarUrl!: string | null;

  /**
   * Focal point and zoom for the tall member portrait, or `null` when the
   * photo was never framed. Written only by `PATCH /profiles/me/photo-framing`
   * (a conditional update keyed on the avatar it framed). `updateMe` resets it
   * to `null` in the same save whenever `avatarUrl` changes. Readers emit it
   * only beside an emitted avatar, through `photoFramingBeside`.
   */
  @Column({ type: 'jsonb', nullable: true, default: null })
  photoFraming!: MemberPhotoFraming | null;

  @Column({
    type: 'enum',
    enum: ProfileVisibility,
    enumName: 'profiles_visibility_enum',
    default: ProfileVisibility.Open,
  })
  visibility!: ProfileVisibility;

  // Availability chips — a preset/custom union stored verbatim as jsonb so the
  // member's chip order and their exact custom wording both survive a
  // round-trip. See src/profiles/open-to.ts for the shared vocabulary.
  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  openTo!: OpenToEntry[];

  @Column({ type: 'text', nullable: true })
  notHereFor!: string | null;

  // Private Settings → Interests preferences — never shown on the public profile,
  // only returned to the owner (see toFullProfile). Distinct from the public
  // `openTo` blurbs.
  @Column({ type: 'text', array: true, default: '{}' })
  identities!: string[];

  // The subset of `identities` the member has explicitly PUBLISHED for
  // member-directory discovery — same vocabulary, opt-in per identity, empty by
  // default. This is the ONLY identity column the directory may filter on
  // (`GET /members?identities=`); `identities` above stays private.
  //
  // A DB CHECK constraint (`CHK_profiles_discoverable_subset`) enforces
  // `discoverable_identities <@ identities`, so un-declaring a private identity
  // MUST un-publish it in the same write — see `ProfilesService.updateMe` and
  // `pruneDiscoverable` in src/profiles/identities.ts.
  @Column({ type: 'text', array: true, default: '{}' })
  discoverableIdentities!: string[];

  @Column({ type: 'text', array: true, default: '{}' })
  lookingFor!: string[];

  // Member-controlled: when true, `lookingFor` is shown on the profile to other
  // viewers. Default false — private until the member opts in. See toFullProfile.
  @Column({ type: 'boolean', default: false })
  lookingForPublic!: boolean;

  @Column({ type: 'text', array: true, default: '{}' })
  tags!: string[];

  // Professional-identity facts, in the same spirit as `tags` above: set by
  // the member, ungated by `visibility` (unlike `location`/`openTo`), opt-in
  // and empty by default with no backfill. Arrays because a member may
  // hold more than one ("Dancer, model & venture builder"). Range-checked
  // against src/profiles/professions.ts; `profession` implies its parent
  // `discipline` — see `reconcileDisciplineProfession`. See
  // AddProfileDisciplineProfessionLanguages1791000000000.
  @Column({ type: 'text', array: true, default: '{}' })
  discipline!: string[];

  @Column({ type: 'text', array: true, default: '{}' })
  profession!: string[];

  // Range-checked against src/profiles/languages.ts. Same opt-in shape as
  // discipline/profession above.
  @Column({ type: 'text', array: true, default: '{}' })
  languages!: string[];

  // Denormalized count of active (non-withdrawn) vouches this member has
  // RECEIVED — kept in sync by VouchService on every vouch create/reactivate/
  // withdraw (atomic `vouch_count = vouch_count ± 1` inside the same
  // transaction as the vouch write; see AddProfileVouchCount1787600100000 for
  // the backfill). Exists so `searchMembers`'s `MostVouched` sort can `ORDER
  // BY` this column directly instead of a correlated `COUNT(*) FROM vouches`
  // subquery evaluated per candidate row.
  //
  // BLOCK-BLIND, DELIBERATELY. THIS IS NOT THE MEMBER-FACING NUMBER.
  //
  // A vouch between two members with a block in either direction is severed:
  // it disappears from the roster and from every count a member reads
  // (`VouchService.activeVouchesReceivedBy`, and its consumers
  // `getVouchCount` / `getVouchCounts` / `listVouchers`). A block or unblock
  // does NOT move this column, and correctly maintaining it from the `blocks`
  // table would mean writing it from four block/unblock paths across two
  // modules while holding locks that a safety action must never fail on.
  // So the column keeps its own simpler definition: "active vouches
  // received, blocks ignored". Against that definition it is exactly right,
  // and no reconciliation is owed.
  //
  // The rule that follows: anything a member or a gate reads must come from
  // `VouchService`, never from here. This column serves ONE consumer, the
  // `MostVouched` ordering, where it is a ranking hint whose error is bounded
  // by how many of a member's own vouchers they have blocked. It is not a
  // number to print, and it is not a number to score.
  @Column({ type: 'integer', default: 0 })
  vouchCount!: number;

  @Column({ type: 'boolean', default: false })
  verified!: boolean;

  // When an admin verified this member, and who. `verified` (above) is the flag
  // every surface reads; these two are the accountability trail behind it,
  // written by the admin "Verify" action (`POST /admin/members/:id/verify`).
  // Both NULL until a verification happens through that endpoint (legacy rows
  // flipped `verified = true` beforehand keep NULLs — see
  // `AddMemberModerationFields1786000400000`). Plain `uuid`, not a relation:
  // `verified_by` is written by id and never eager-loaded, with the FK
  // (`ON DELETE SET NULL`) enforced at the DB level so the record outlives the
  // verifying admin's account.
  @Column({ type: 'timestamptz', nullable: true })
  verifiedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  verifiedBy!: string | null;

  // Member-controlled: when true, the member's trust network (vouchers/vouches)
  // is hidden on member-facing surfaces. Admins still see it (safety tool),
  // flagged via TrustNodeDTO.private. Default false.
  @Column({ type: 'boolean', default: false })
  privateNetwork!: boolean;

  // Member-controlled: when true, the member has consented to being featured
  // (member quote / changemaker highlight) on the admin-curated live landing
  // page. Default false — opt-in only. See ProfilesController's own-profile
  // privacy PATCH and the `landing_feature` table.
  @Column({ type: 'boolean', default: false })
  featuredConsent!: boolean;

  @Column({ type: 'boolean', default: true })
  photoVisible!: boolean;

  @Column({ type: 'boolean', default: true })
  hoodVisible!: boolean;

  @Column({ type: 'boolean', default: true })
  vouchersVisible!: boolean;

  /**
   * Whether this member's QueerPulse Ambassador tag shows. Lives on the
   * profile so the choice survives a revoke and re-grant. Off hides the tag,
   * the directory filter entry and the invitee welcome line; the perks stay.
   */
  @Column({ type: 'boolean', default: true })
  isAmbassadorTagVisible!: boolean;

  @Column({ type: 'text', nullable: true })
  now!: string | null;

  // When `now` last CHANGED, which is what the profile card dates. Null
  // until the member's first status change after this column shipped: the
  // card omits the "Updated ..." line rather than dating it from a
  // backfilled guess.
  @Column({ type: 'timestamptz', nullable: true })
  nowUpdatedAt!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  hiddenUntil!: Date | null;

  // Indexed for AdminMembersService.list's `filter === 'new'` window
  // (`.andWhere('profile.joinedAt >= :since', ...)`) — see
  // AddAdminMemberIndexes1787600200000.
  @Index('IDX_profiles_joined_at')
  @Column({ type: 'timestamptz', default: () => 'now()' })
  joinedAt!: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
