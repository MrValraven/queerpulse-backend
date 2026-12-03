import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { Community } from '../../communities/entities/community.entity';
import { Subprofile } from '../../subprofiles/entities/subprofile.entity';
import { User } from '../../users/entities/user.entity';

/**
 * The public surface a copy is made for. Each value names one image slot a
 * signed-out visitor may see, and the eligibility fragment of that surface
 * (`eligibility/*.eligibility.ts`) decides, on every request, whether the
 * copy is still served. Stored in `public_copies.surface` (varchar 40).
 */
export enum PublicCopySurface {
  ProfileAvatar = 'profile-avatar',
  ProfileWork = 'profile-work',
  CommunityCover = 'community-cover',
  CommunityAvatar = 'community-avatar',
  PersonaAvatar = 'persona-avatar',
  PersonaCover = 'persona-cover',
  PersonaItem = 'persona-item',
  PersonaPost = 'persona-post',
  StudioPreviewCover = 'studio-preview-cover',
  CouncilSeatAvatar = 'council-seat-avatar',
  PressContactAvatar = 'press-contact-avatar',
  InviteInviterAvatar = 'invite-inviter-avatar',
  QuizHostAvatar = 'quiz-host-avatar',
}

/**
 * Members-only images: the registry of public copies.
 *
 * Every uploaded object is served to signed-in active members only. A public
 * surface (an opt-in public profile, a signed-out community teaser, an open
 * persona page, a small public face) shows a COPY of its image instead,
 * minted under `public-copies/<uuid>/<uuid><ext>` by
 * `StorageService.copyObjectToPublicCopyScope`, so the key names nobody and
 * the original key never reaches a signed-out visitor.
 *
 * One row per live copy:
 * - `public_key`: the copy's bare key, the primary key.
 * - `surface`: the `PublicCopySurface` it serves.
 * - `user_id`, `community_id`, `subprofile_id`: whose image it is, each
 *   cascading on delete so an erased member, a deleted community or a
 *   deleted persona takes its rows along (the orphan sweep then reclaims the
 *   objects, since no row names them any more).
 * - `target_ref`: the id of the item, post, seat, contact, invite, quiz or
 *   preview the image belongs to, for surfaces with more than one image per
 *   owner.
 * - `source_key`: the raw column value the copy was made from. Every
 *   eligibility fragment requires it to equal the live column, so a replaced
 *   source stops serving on the next request.
 *
 * The migration also holds a unique expression index
 * (`UQ_public_copies_target`) over `surface` and the four target columns
 * (nulls read as empty), so a target has at most one live copy. TypeORM
 * cannot declare an expression index, so it lives in the migration only.
 * Neither key is a media reference (`RULED_OUT_IMAGE_FIELDS`):
 * `StorageMaintenanceService` keeps a live copy through its own lookup, and
 * the source column keeps its own object. Migration
 * `1841900000000-AddPublicCopies`.
 */
@Entity('public_copies')
export class PublicCopy {
  /** Bare copy key, e.g. `public-copies/<uuid>/<uuid>.jpg`. */
  @PrimaryColumn({
    type: 'varchar',
    primaryKeyConstraintName: 'PK_public_copies',
  })
  publicKey!: string;

  @Column({ type: 'varchar', length: 40 })
  surface!: PublicCopySurface;

  @Index('IDX_public_copies_user_id')
  @Column({ type: 'uuid', nullable: true })
  userId!: string | null;

  @ManyToOne(() => User, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_public_copies_user',
  })
  user?: User | null;

  @Index('IDX_public_copies_community_id')
  @Column({ type: 'uuid', nullable: true })
  communityId!: string | null;

  @ManyToOne(() => Community, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({
    name: 'community_id',
    foreignKeyConstraintName: 'FK_public_copies_community',
  })
  community?: Community | null;

  @Index('IDX_public_copies_subprofile_id')
  @Column({ type: 'uuid', nullable: true })
  subprofileId!: string | null;

  @ManyToOne(() => Subprofile, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
    nullable: true,
  })
  @JoinColumn({
    name: 'subprofile_id',
    foreignKeyConstraintName: 'FK_public_copies_subprofile',
  })
  subprofile?: Subprofile | null;

  /** The item, post, seat, contact, invite, quiz or preview id the image
   *  belongs to, or null when the owner has one image on this surface. */
  @Column({ type: 'varchar', nullable: true })
  targetRef!: string | null;

  /** The raw column value the copy was made from. */
  @Column({ type: 'varchar' })
  sourceKey!: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
