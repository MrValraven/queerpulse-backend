import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

/**
 * One member's Cinema access, copied from `StudioAccessGrant`. The row is the
 * grant; deleting it revokes. `granted_by_id` is set null when the staff
 * account is erased. Migration `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_access_grants')
@Index('UQ_cinema_access_grants_user_id', { synchronize: false })
@Index('IDX_cinema_access_grants_granted_by_id', { synchronize: false })
export class CinemaAccessGrant {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_access_grants',
  })
  id!: string;

  @Column({ type: 'uuid' })
  userId!: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_cinema_access_grants_user',
  })
  user?: User;

  @Column({ type: 'uuid', nullable: true })
  grantedById!: string | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'granted_by_id',
    foreignKeyConstraintName: 'FK_cinema_access_grants_granted_by',
  })
  grantedBy?: User | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
