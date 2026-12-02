import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { MemberPhotoFraming } from '../../profiles/member-photo-framing';

export enum LandingSection {
  Member = 'member',
  Community = 'community',
  Changemaker = 'changemaker',
  // A public, upcoming gathering (`events` row) and a published magazine
  // story (`magazine_article` row). `section` is a varchar(20), so adding a
  // value needs no migration.
  Gathering = 'gathering',
  Story = 'story',
}

/**
 * A member slot's stored copy: the admin-authored text plus the homepage-only
 * photo override. The override fields are written by the server alone and
 * never come back out on an admin read (`memberTextCopy`). The member's own
 * profile tagline, avatar and framing are never touched by any of them.
 */
export interface LandingMemberCopy {
  quote: string;
  /** Homepage-only subtitle. Absent means "use the profile tagline". */
  subtitle?: string;
  // ---- server-managed: never accepted from a request, never emitted ----
  /** homepage-landing scoped copy of the staff upload. */
  photoKey?: string;
  /** ISO instant the consent tick was given for `photoKey`. */
  photoConsentedAt?: string;
  /** Staff user id who confirmed consent for `photoKey`. */
  photoConsentedBy?: string;
  /** Framing of the photo the homepage shows. */
  photoFraming?: MemberPhotoFraming;
  /** The stored photo value (`photoKey`, or the profile's stored `avatarUrl`)
   *  the framing was made on. Framing is emitted only while it still matches. */
  photoFramedKey?: string;
}

export type LandingCopy =
  | LandingMemberCopy
  | { blurb?: string }
  | { cause: string; blurb: string; tags?: string[] };

/** The member copy keys the server owns. A request carrying any of them has
 *  it stripped; an admin read never emits them. */
export const LANDING_MEMBER_SERVER_FIELDS = [
  'photoKey',
  'photoConsentedAt',
  'photoConsentedBy',
  'photoFraming',
  'photoFramedKey',
] as const;

/**
 * An admin-curated feature slot on the live landing page: a member quote, a
 * community blurb, a changemaker highlight, or a gathering or story with an
 * optional short kicker line. `targetId` points at the
 * featured entity's id (its meaning depends on `section`); `copy` is the
 * admin-authored text shown alongside it, shape-validated per section by
 * `validateLandingCopy`.
 */
@Entity('landing_feature')
@Index('IDX_landing_feature_section_active_position', [
  'section',
  'active',
  'position',
])
@Index('UQ_landing_feature_section_target', ['section', 'targetId'], {
  unique: true,
})
export class LandingFeature {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 20 })
  section!: LandingSection;

  @Column({ type: 'uuid' })
  targetId!: string;

  @Column({ type: 'int', default: 0 })
  position!: number;

  @Column({ type: 'jsonb' })
  copy!: LandingCopy;

  @Column({ type: 'boolean', default: true })
  active!: boolean;

  // Null once the staff member who created the slot has been erased (ENG-716).
  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
