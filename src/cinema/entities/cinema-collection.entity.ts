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
import type { CinemaPublishStatus } from '../cinema.constants';

/**
 * A staff-programmed Cinema collection. Members see it only while `status`
 * is `published` (`published_at` is then always set, and unpublishing clears
 * it). `is_shorts_shelf` marks the shorts shelf on the hub. `cover_image_url`
 * is a registered media reference. Migration `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_collections')
@Index('UQ_cinema_collections_slug', { synchronize: false })
@Index('IDX_cinema_collections_status_position', { synchronize: false })
@Index('IDX_cinema_collections_cover_image_url', { synchronize: false })
@Index('IDX_cinema_collections_created_by_id', { synchronize: false })
export class CinemaCollection {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_collections',
  })
  id!: string;

  @Column({ type: 'varchar', length: 80 })
  slug!: string;

  @Column({ type: 'varchar', length: 120 })
  title!: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  tagline!: string | null;

  @Column({ type: 'text', nullable: true })
  essay!: string | null;

  @Column({ type: 'varchar', nullable: true })
  coverImageUrl!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'draft' })
  status!: CinemaPublishStatus;

  @Column({ type: 'boolean', default: false })
  isShortsShelf!: boolean;

  @Column({ type: 'integer' })
  position!: number;

  @Column({ type: 'timestamptz', nullable: true })
  publishedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  createdById!: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'created_by_id',
    foreignKeyConstraintName: 'FK_cinema_collections_created_by',
  })
  createdBy?: User | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
