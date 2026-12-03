import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { Subprofile } from '../../subprofiles/entities/subprofile.entity';
import { User } from '../../users/entities/user.entity';
import { CinemaTitle } from './cinema-title.entity';

/**
 * One pick in a week of the Cinema programme. `week_starts_on` is always a
 * Monday (Europe/Lisbon week, `CHK_cinema_programme_picks_monday`), positions
 * run 0 to 7 and position 0 is the cover. A title appears once per week.
 * Member reads drop picks that fail `visibleCinemaTitleSql` and renumber the
 * rest from 0. Migration `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_programme_picks')
@Unique('UQ_cinema_programme_picks_week_title', ['weekStartsOn', 'titleId'])
@Unique('UQ_cinema_programme_picks_week_position', ['weekStartsOn', 'position'])
@Index('IDX_cinema_programme_picks_title_week', { synchronize: false })
@Index('IDX_cinema_programme_picks_curator_week', { synchronize: false })
@Index('IDX_cinema_programme_picks_created_by_id', { synchronize: false })
export class CinemaProgrammePick {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_programme_picks',
  })
  id!: string;

  // A `date` column, read and written as `YYYY-MM-DD`.
  @Column({ type: 'date' })
  weekStartsOn!: string;

  @Column({ type: 'uuid' })
  titleId!: string;

  @ManyToOne(() => CinemaTitle, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'title_id',
    foreignKeyConstraintName: 'FK_cinema_programme_picks_title',
  })
  title?: CinemaTitle;

  @Column({ type: 'integer' })
  position!: number;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  note!: string | null;

  @Column({ type: 'uuid', nullable: true })
  curatorPersonaId!: string | null;

  @ManyToOne(() => Subprofile, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'curator_persona_id',
    foreignKeyConstraintName: 'FK_cinema_programme_picks_curator',
  })
  curatorPersona?: Subprofile | null;

  @Column({ type: 'uuid', nullable: true })
  createdById!: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({
    name: 'created_by_id',
    foreignKeyConstraintName: 'FK_cinema_programme_picks_created_by',
  })
  createdBy?: User | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
