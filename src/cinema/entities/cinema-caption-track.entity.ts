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
import type { CinemaCaptionTrackStatus } from '../cinema.constants';
import { CinemaTitle } from './cinema-title.entity';

/**
 * A WebVTT caption or subtitle track on a Cinema title: one per title,
 * language and `is_closed_captions`. The file lives in the bucket at
 * `vtt_key` (a registered media reference) and is attached to the title's
 * Mux asset as a text track. Migration `AddCinemaV1_1841100000000`.
 *
 * `mux_asset_id` names the asset the track was attached to, so a webhook for
 * an older asset's track (after a replacement upload) is ignored. A
 * `track.errored` event never turns a `ready` track into `errored`.
 */
@Entity('cinema_caption_tracks')
@Index('UQ_cinema_caption_tracks_title_language_cc', { synchronize: false })
@Index('UQ_cinema_caption_tracks_mux_track_id', { synchronize: false })
@Index('IDX_cinema_caption_tracks_pending', { synchronize: false })
@Index('IDX_cinema_caption_tracks_ready_title', { synchronize: false })
@Index('IDX_cinema_caption_tracks_vtt_key', { synchronize: false })
export class CinemaCaptionTrack {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_caption_tracks',
  })
  id!: string;

  @Column({ type: 'uuid' })
  titleId!: string;

  @ManyToOne(() => CinemaTitle, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'title_id',
    foreignKeyConstraintName: 'FK_cinema_caption_tracks_title',
  })
  title?: CinemaTitle;

  // BCP 47 subset: `^[a-z]{2}(-[A-Z]{2})?$`.
  @Column({ type: 'varchar', length: 5 })
  language!: string;

  @Column({ type: 'varchar', length: 60 })
  label!: string;

  @Column({ type: 'boolean' })
  isClosedCaptions!: boolean;

  @Column({ type: 'varchar', length: 512 })
  vttKey!: string;

  @Column({ type: 'varchar', nullable: true })
  muxAssetId!: string | null;

  @Column({ type: 'varchar', nullable: true })
  muxTrackId!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: CinemaCaptionTrackStatus;

  // Names the cause when `status` is `errored`.
  @Column({ type: 'text', nullable: true })
  errorMessage!: string | null;

  // When the Mux text track was last requested; the reconciliation sweep
  // reads pending tracks by it.
  @Column({ type: 'timestamptz', nullable: true })
  attachRequestedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
