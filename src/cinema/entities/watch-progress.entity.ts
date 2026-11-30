import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import { CinemaTitle } from './cinema-title.entity';

@Entity('cinema_watch_progress')
@Unique('UQ_cinema_watch_progress_user_title', ['userId', 'titleId'])
// Continue watching and the member export read a member's rows newest first
// (`user_id`, `updated_at DESC`). The descending index lives in migration
// `AddCinemaV1_1841100000000` only.
@Index('IDX_cinema_watch_progress_user_updated', { synchronize: false })
export class WatchProgress {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @Index('IDX_cinema_watch_progress_title_id')
  @Column({ type: 'uuid' })
  titleId!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user!: User;

  @ManyToOne(() => CinemaTitle, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'title_id' })
  title!: CinemaTitle;

  @Column({ type: 'integer' })
  positionSeconds!: number;

  // Set exactly once, when this user's first progress report crosses the
  // view threshold: the NULL guard makes view counting idempotent.
  @Column({ type: 'timestamptz', nullable: true })
  viewCountedAt!: Date | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
