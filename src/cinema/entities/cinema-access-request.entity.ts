import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

/**
 * A member's request for Cinema access, copied from `StudioAccessRequest`
 * (one row per member). Staff work the queue oldest first: the index
 * `IDX_cinema_access_requests_queue` (`created_at ASC`, `id ASC`) lives in
 * migration `AddCinemaV1_1841100000000`. Granting deletes the row.
 */
@Entity('cinema_access_requests')
@Unique('UQ_cinema_access_requests_user', ['userId'])
@Index('IDX_cinema_access_requests_queue', { synchronize: false })
export class CinemaAccessRequest {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_access_requests',
  })
  id!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_cinema_access_requests_user',
  })
  user?: User;

  // True when the request came through a member invite (migration
  // `AddCinemaFollowups_1841400000000`).
  @Column({ type: 'boolean', default: false })
  isFromInvite!: boolean;

  @Column({ type: 'timestamptz', precision: 3, default: () => 'now()' })
  createdAt!: Date;
}
