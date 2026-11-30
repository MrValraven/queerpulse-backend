import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { CinemaTitle } from './cinema-title.entity';

/**
 * A content note on a Cinema title, in `position` order (unique per title),
 * written by staff. The optional seconds range must be non-negative with
 * `end_seconds >= start_seconds` (`CHK_cinema_content_notes_seconds`).
 * Migration `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_content_notes')
@Index('UQ_cinema_content_notes_title_position', { synchronize: false })
export class CinemaContentNote {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_content_notes',
  })
  id!: string;

  @Column({ type: 'uuid' })
  titleId!: string;

  @ManyToOne(() => CinemaTitle, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'title_id',
    foreignKeyConstraintName: 'FK_cinema_content_notes_title',
  })
  title?: CinemaTitle;

  @Column({ type: 'varchar', length: 80 })
  topic!: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  detail!: string | null;

  @Column({ type: 'integer', nullable: true })
  startSeconds!: number | null;

  @Column({ type: 'integer', nullable: true })
  endSeconds!: number | null;

  @Column({ type: 'integer' })
  position!: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
