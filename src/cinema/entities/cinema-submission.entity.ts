import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Subprofile } from '../../subprofiles/entities/subprofile.entity';
import { User } from '../../users/entities/user.entity';
import type {
  CinemaCaptionAvailability,
  CinemaFormat,
  CinemaSubmissionStatus,
  CinemaSubmissionVideoStatus,
  CinemaVideoFailureReason,
} from '../cinema.constants';
import { CinemaOpenCall } from './cinema-open-call.entity';
import { CinemaTitle } from './cinema-title.entity';

/**
 * A film a member submitted to Cinema, optionally to an open call, with the
 * rights warranty they confirmed (`rights_confirmed_at`, `terms_version`).
 * Accepting creates a draft title (`created_title_id`, unique). Migration
 * `AddCinemaV1_1841100000000`.
 *
 * `screener_url` (always https) and `notes` are private to the submitter and
 * staff and never reach logs, metrics, Sentry `extra` or breadcrumbs.
 * `poster_key` is a registered media reference. Mux ids and the upload URL
 * are private and never logged.
 */
@Entity('cinema_submissions')
@Index('IDX_cinema_submissions_submitter_created', { synchronize: false })
@Index('IDX_cinema_submissions_status_created', { synchronize: false })
@Index('IDX_cinema_submissions_open_call_id', { synchronize: false })
@Index('IDX_cinema_submissions_persona_id', { synchronize: false })
@Index('IDX_cinema_submissions_decided_by_id', { synchronize: false })
@Index('UQ_cinema_submissions_created_title_id', { synchronize: false })
@Index('IDX_cinema_submissions_poster_key', { synchronize: false })
@Index('UQ_cinema_submissions_mux_upload_id', { synchronize: false })
@Index('UQ_cinema_submissions_mux_asset_id', { synchronize: false })
@Index('IDX_cinema_submissions_video_sweep', { synchronize: false })
@Index('IDX_cinema_submissions_closed_assets', { synchronize: false })
export class CinemaSubmission {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_submissions',
  })
  id!: string;

  @Column({ type: 'uuid' })
  submitterUserId!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'submitter_user_id',
    foreignKeyConstraintName: 'FK_cinema_submissions_submitter',
  })
  submitter?: User;

  @Column({ type: 'uuid', nullable: true })
  personaId!: string | null;

  @ManyToOne(() => Subprofile, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'persona_id',
    foreignKeyConstraintName: 'FK_cinema_submissions_persona',
  })
  persona?: Subprofile | null;

  @Column({ type: 'uuid', nullable: true })
  openCallId!: string | null;

  @ManyToOne(() => CinemaOpenCall, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'open_call_id',
    foreignKeyConstraintName: 'FK_cinema_submissions_open_call',
  })
  openCall?: CinemaOpenCall | null;

  @Column({ type: 'varchar', length: 16, default: 'received' })
  status!: CinemaSubmissionStatus;

  @Column({ type: 'varchar', length: 200 })
  title!: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  originalTitle!: string | null;

  @Column({ type: 'varchar', length: 120 })
  directorName!: string;

  @Column({ type: 'integer', nullable: true })
  year!: number | null;

  // 1 to 600 (`CHK_cinema_submissions_runtime`).
  @Column({ type: 'integer' })
  runtimeMinutes!: number;

  @Column({ type: 'varchar', length: 2, nullable: true })
  country!: string | null;

  @Column({ type: 'varchar', length: 2, nullable: true })
  language!: string | null;

  @Column({ type: 'varchar', length: 16 })
  format!: CinemaFormat;

  @Column({ type: 'varchar', length: 2000 })
  synopsis!: string;

  @Column({ type: 'text', nullable: true })
  statement!: string | null;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  contentNotes!: {
    topic: string;
    detail: string | null;
    startSeconds: number | null;
    endSeconds: number | null;
  }[];

  @Column({ type: 'varchar', length: 8 })
  captionAvailability!: CinemaCaptionAvailability;

  @Column({ type: 'varchar', length: 5, array: true, default: '{}' })
  captionLanguages!: string[];

  @Column({ type: 'varchar', nullable: true })
  posterKey!: string | null;

  // Private: never logged (see the class comment). Null when the submission
  // carries an uploaded film file and no link.
  @Column({ type: 'varchar', length: 2000, nullable: true })
  screenerUrl!: string | null;

  // Film file state (migration `AddCinemaFollowups_1841400000000`). Private
  // Mux ids: never logged.
  @Column({ type: 'varchar', length: 16, default: 'none' })
  videoStatus!: CinemaSubmissionVideoStatus;

  @Column({ type: 'varchar', length: 48, nullable: true })
  videoFailureReason!: CinemaVideoFailureReason | null;

  @Column({ type: 'varchar', nullable: true })
  muxUploadId!: string | null;

  @Column({ type: 'varchar', nullable: true })
  muxAssetId!: string | null;

  @Column({ type: 'varchar', nullable: true })
  muxPlaybackId!: string | null;

  @Column({ type: 'varchar', nullable: true })
  replacedMuxAssetId!: string | null;

  @Column({ type: 'integer', nullable: true })
  videoDurationSeconds!: number | null;

  @Column({ type: 'varchar', nullable: true })
  videoAspectRatio!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  videoLastEventAt!: Date | null;

  // Private: never logged (see the class comment).
  @Column({ type: 'varchar', length: 2000, nullable: true })
  notes!: string | null;

  @Column({ type: 'timestamptz' })
  rightsConfirmedAt!: Date;

  @Column({ type: 'varchar', length: 64 })
  termsVersion!: string;

  @Column({ type: 'uuid', nullable: true })
  decidedById!: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'decided_by_id',
    foreignKeyConstraintName: 'FK_cinema_submissions_decided_by',
  })
  decidedBy?: User | null;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt!: Date | null;

  @Column({ type: 'varchar', length: 2000, nullable: true })
  decisionNote!: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdTitleId!: string | null;

  @ManyToOne(() => CinemaTitle, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'created_title_id',
    foreignKeyConstraintName: 'FK_cinema_submissions_created_title',
  })
  createdTitle?: CinemaTitle | null;

  // Millisecond precision: the staff queue and "my submissions" page on it.
  @Column({ type: 'timestamptz', precision: 3, default: () => 'now()' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
