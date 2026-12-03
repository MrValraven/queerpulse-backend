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

/** Where a member slot's homepage photo came from: a staff upload, or a copy
 *  of the member's own profile avatar made when staff activated the slot. */
export type LandingMemberPhotoSource = 'staff' | 'avatar';

/**
 * A member slot's stored copy: the admin-authored text plus the homepage-only
 * photo. The photo fields are written by the server alone and never come back
 * out on an admin read (`memberTextCopy`). The member's own profile tagline,
 * avatar and framing are never touched by any of them.
 *
 * The public homepage never serves the member's private avatar key. A slot
 * shows its own homepage-landing copy: the staff upload, else a copy of the
 * avatar made when staff activated the slot (`photoSource: 'avatar'`), which
 * stops serving the moment the avatar it was copied from changes.
 */
export interface LandingMemberCopy {
  quote: string;
  /** Homepage-only subtitle. Absent means "use the profile tagline". */
  subtitle?: string;
  // ---- server-managed: never accepted from a request, never emitted ----
  /** homepage-landing scoped copy of the staff upload or of the avatar. */
  photoKey?: string;
  /** Where `photoKey` came from. Absent on a slot saved before this field
   *  existed: a stored `photoKey` then is a staff upload. */
  photoSource?: LandingMemberPhotoSource;
  /** With `photoSource: 'avatar'`: the profile's stored `avatarUrl` value the
   *  copy was made from (an external URL is recorded with no `photoKey`). The
   *  copy is served only while the profile still stores this value. */
  photoSourceKey?: string;
  /** ISO instant the consent tick was given for `photoKey`. */
  photoConsentedAt?: string;
  /** Staff user id who confirmed consent for `photoKey`. */
  photoConsentedBy?: string;
  /** Framing of the photo the homepage shows. */
  photoFraming?: MemberPhotoFraming;
  /** The stored photo value (`photoKey`, or an external avatar URL) the
   *  framing was made on. Framing is emitted only while it still matches. */
  photoFramedKey?: string;
}

/**
 * The server-managed image fields of a community, gathering or story slot:
 * a homepage-landing copy of the target's cover (community and gathering
 * `cover_image_url`, story `hero_image_key`), made when the slot is created
 * and refreshed by `LandingImageSyncService` when the cover changes. Only
 * the server writes them; `validateLandingCopy` strips them from a request
 * and an admin read leaves them out.
 */
export interface LandingSlotImageFields {
  /** homepage-landing scoped copy of the target's cover. */
  imageKey?: string;
  /** The target's stored cover value the copy was made from (an external
   *  URL, or a value no copy could be made of, is recorded with no
   *  `imageKey`). The copy is served only while the target still stores it. */
  imageSourceKey?: string;
}

/** Community, gathering and story slots: an optional blurb or kicker line. */
export type LandingBlurbCopy = { blurb?: string } & LandingSlotImageFields;

export type LandingCopy =
  | LandingMemberCopy
  | LandingBlurbCopy
  | { cause: string; blurb: string; tags?: string[] };

/** The member copy keys the server owns. A request carrying any of them has
 *  it stripped; an admin read never emits them. */
export const LANDING_MEMBER_SERVER_FIELDS = [
  'photoKey',
  'photoSource',
  'photoSourceKey',
  'photoConsentedAt',
  'photoConsentedBy',
  'photoFraming',
  'photoFramedKey',
] as const;

/** The community, gathering and story copy keys the server owns. A request
 *  carrying any of them has it stripped; an admin read never emits them. */
export const LANDING_SLOT_IMAGE_SERVER_FIELDS = [
  'imageKey',
  'imageSourceKey',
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
