import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import type {
  CinemaFormat,
  CinemaMood,
  CinemaTakedownReason,
} from '../cinema.constants';

export enum TitleKind {
  Film = 'film',
  Short = 'short',
}

export enum TitleStatus {
  Draft = 'draft',
  AwaitingUpload = 'awaiting_upload',
  Processing = 'processing',
  Ready = 'ready',
  Failed = 'failed',
}

/**
 * A Cinema title (film or short). Cinema v1 columns come from migration
 * `AddCinemaV1_1841100000000`. A member sees a title only while it passes
 * `visibleCinemaTitleSql` (status `ready`, published, not removed); every
 * member read goes through that predicate, so a take down drops the title
 * from every surface at once.
 *
 * The browse and admin indexes are partial, descending, GIN or expression
 * indexes that TypeORM metadata cannot express, so they live in the
 * migration only and are declared here by name with `synchronize: false`.
 * `source_submission_id` has its foreign key in the migration only (no
 * relation here, which keeps the circular import out of the entities).
 */
@Entity('cinema_titles')
@Index('UQ_cinema_titles_slug', { synchronize: false })
@Index('IDX_cinema_titles_visible_published', { synchronize: false })
@Index('IDX_cinema_titles_visible_title_lower', { synchronize: false })
@Index('IDX_cinema_titles_countries', { synchronize: false })
@Index('IDX_cinema_titles_moods', { synchronize: false })
@Index('IDX_cinema_titles_updated_at', { synchronize: false })
@Index('IDX_cinema_titles_removed_by_id', { synchronize: false })
@Index('IDX_cinema_titles_source_submission_id', { synchronize: false })
@Index('IDX_cinema_titles_first_published_at', { synchronize: false })
export class CinemaTitle {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({
    type: 'enum',
    enum: TitleKind,
    enumName: 'cinema_titles_kind_enum',
  })
  kind!: TitleKind;

  @Column({ type: 'varchar' })
  title!: string;

  // Public address of the film page (`/cinema/titles/by-slug/:slug`).
  // Unique, `^[a-z0-9]+(-[a-z0-9]+)*$`, 1 to 80 characters. Titles that
  // existed before Cinema v1 were backfilled by the migration.
  @Column({ type: 'varchar', length: 80 })
  slug!: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  format!: CinemaFormat | null;

  @Column({ type: 'integer', nullable: true })
  year!: number | null;

  // ISO 3166-1 alpha-2 codes, uppercase, at most 10.
  @Column({ type: 'varchar', length: 2, array: true, default: '{}' })
  countries!: string[];

  // ISO 639-1 codes, at most 10.
  @Column({ type: 'varchar', length: 2, array: true, default: '{}' })
  spokenLanguages!: string[];

  @Column({ type: 'text', nullable: true })
  description!: string | null;

  @Column({ type: 'text', nullable: true })
  directorStatement!: string | null;

  // At most 3, from `CINEMA_MOODS`.
  @Column({ type: 'varchar', length: 16, array: true, default: '{}' })
  moods!: CinemaMood[];

  @Column({ type: 'boolean', default: false })
  hasPhotosensitivityWarning!: boolean;

  @Column({ type: 'varchar', nullable: true })
  coverImageUrl!: string | null;

  @Index('IDX_cinema_titles_status')
  @Column({
    type: 'enum',
    enum: TitleStatus,
    enumName: 'cinema_titles_status_enum',
    default: TitleStatus.Draft,
  })
  status!: TitleStatus;

  @Column({ type: 'text', nullable: true })
  errorMessage!: string | null;

  @Index('UQ_cinema_titles_mux_upload_id', {
    unique: true,
    where: '"mux_upload_id" IS NOT NULL',
  })
  @Column({ type: 'varchar', nullable: true })
  muxUploadId!: string | null;

  @Index('UQ_cinema_titles_mux_asset_id', {
    unique: true,
    where: '"mux_asset_id" IS NOT NULL',
  })
  @Column({ type: 'varchar', nullable: true })
  muxAssetId!: string | null;

  @Column({ type: 'varchar', nullable: true })
  muxPlaybackId!: string | null;

  // In-flight replacement of a ready title: the new upload/asset live here
  // until video.asset.ready, then swap into the mux_* columns atomically.
  @Index('UQ_cinema_titles_pending_mux_upload_id', {
    unique: true,
    where: '"pending_mux_upload_id" IS NOT NULL',
  })
  @Column({ type: 'varchar', nullable: true })
  pendingMuxUploadId!: string | null;

  @Index('UQ_cinema_titles_pending_mux_asset_id', {
    unique: true,
    where: '"pending_mux_asset_id" IS NOT NULL',
  })
  @Column({ type: 'varchar', nullable: true })
  pendingMuxAssetId!: string | null;

  // Stamped on every ingest state transition (upload minted, asset created,
  // asset ready/errored). Reconciliation cuts stale in-flight titles on THIS,
  // not updated_at: view-count increments bump updated_at and would otherwise
  // hide a title that is genuinely stuck mid-ingest.
  @Index('IDX_cinema_titles_last_ingest_event_at')
  @Column({ type: 'timestamptz', nullable: true })
  lastIngestEventAt!: Date | null;

  @Column({ type: 'integer', nullable: true })
  durationSeconds!: number | null;

  @Column({ type: 'varchar', nullable: true })
  aspectRatio!: string | null;

  @Index('IDX_cinema_titles_published_at')
  @Column({ type: 'timestamptz', nullable: true })
  publishedAt!: Date | null;

  // The first time the title went live; never cleared by a take down or a
  // re-publish (migration `AddCinemaFollowups_1841400000000`).
  @Column({ type: 'timestamptz', nullable: true })
  firstPublishedAt!: Date | null;

  @Column({ type: 'integer', default: 0 })
  viewCount!: number;

  // Reversible take down. `removed_at` and `removed_reason_code` are set and
  // cleared together (`CHK_cinema_titles_removed_pair`). A title removed with
  // `filmmaker_withdrawn` cannot be restored by staff.
  @Column({ type: 'timestamptz', nullable: true })
  removedAt!: Date | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  removedReasonCode!: CinemaTakedownReason | null;

  // Staff-only note, at most 500 characters. Never shown to members.
  @Column({ type: 'varchar', length: 500, nullable: true })
  removedNote!: string | null;

  @Column({ type: 'uuid', nullable: true })
  removedById!: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'removed_by_id',
    foreignKeyConstraintName: 'FK_cinema_titles_removed_by',
  })
  removedBy?: User | null;

  // The accepted submission this draft title was created from. Foreign key
  // `FK_cinema_titles_source_submission` (ON DELETE SET NULL) lives in the
  // migration only.
  @Column({ type: 'uuid', nullable: true })
  sourceSubmissionId!: string | null;

  @Index('IDX_cinema_titles_created_by')
  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'created_by' })
  createdBy!: User | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
