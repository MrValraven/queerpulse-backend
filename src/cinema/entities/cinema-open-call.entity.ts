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
  CinemaOpenCallType,
  CinemaPublishStatus,
} from '../cinema.constants';

/**
 * A staff-published Cinema open call (commission, residency, mentorship or
 * programme). Members see it only while `status` is `published`; unpublishing
 * clears `published_at`. `details` is a JSON array of at most 20
 * `{ label, value }` rows (`CHK_cinema_open_calls_details`). Migration
 * `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_open_calls')
@Index('UQ_cinema_open_calls_slug', { synchronize: false })
@Index('IDX_cinema_open_calls_status_deadline', { synchronize: false })
@Index('IDX_cinema_open_calls_created_by_id', { synchronize: false })
export class CinemaOpenCall {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_open_calls',
  })
  id!: string;

  @Column({ type: 'varchar', length: 80 })
  slug!: string;

  @Column({ type: 'varchar', length: 120 })
  title!: string;

  @Column({ type: 'varchar', length: 16 })
  callType!: CinemaOpenCallType;

  @Column({ type: 'text' })
  brief!: string;

  @Column({ type: 'jsonb', default: () => "'[]'::jsonb" })
  details!: { label: string; value: string }[];

  @Column({ type: 'timestamptz' })
  deadlineAt!: Date;

  @Column({ type: 'varchar', length: 16, default: 'draft' })
  status!: CinemaPublishStatus;

  @Column({ type: 'timestamptz', nullable: true })
  publishedAt!: Date | null;

  @Column({ type: 'uuid', nullable: true })
  createdById!: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'created_by_id',
    foreignKeyConstraintName: 'FK_cinema_open_calls_created_by',
  })
  createdBy?: User | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
