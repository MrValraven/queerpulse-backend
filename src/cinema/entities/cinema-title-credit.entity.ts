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
import { Subprofile } from '../../subprofiles/entities/subprofile.entity';
import type { CinemaCreditRole, CinemaIdentityTag } from '../cinema.constants';
import { CinemaTitle } from './cinema-title.entity';

/**
 * One credit on a Cinema title, in `position` order (unique per title). A
 * credit may link a persona; while that persona passes
 * `listenablePersonaSql` the film page links it, otherwise it shows the plain
 * `display_name`. Migration `AddCinemaV1_1841100000000`.
 *
 * `identity_tags` is written only by the owners of the linked persona through
 * `PUT /cinema/credits/:id/identity-tags`; staff writes never set it, and it
 * is never logged.
 */
@Entity('cinema_title_credits')
@Index('UQ_cinema_title_credits_title_position', { synchronize: false })
@Index('IDX_cinema_title_credits_persona_id', { synchronize: false })
@Index('IDX_cinema_title_credits_identity_tags', { synchronize: false })
export class CinemaTitleCredit {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_title_credits',
  })
  id!: string;

  @Column({ type: 'uuid' })
  titleId!: string;

  @ManyToOne(() => CinemaTitle, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'title_id',
    foreignKeyConstraintName: 'FK_cinema_title_credits_title',
  })
  title?: CinemaTitle;

  @Column({ type: 'varchar', length: 24 })
  role!: CinemaCreditRole;

  @Column({ type: 'uuid', nullable: true })
  personaId!: string | null;

  @ManyToOne(() => Subprofile, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'persona_id',
    foreignKeyConstraintName: 'FK_cinema_title_credits_persona',
  })
  persona?: Subprofile | null;

  @Column({ type: 'varchar', length: 120 })
  displayName!: string;

  @Column({ type: 'integer' })
  position!: number;

  // Self-declared by the linked persona's owners only (see the class
  // comment). Counts in browse `madeBy` filters and facets only while the
  // persona is listenable.
  @Column({ type: 'varchar', length: 16, array: true, default: '{}' })
  identityTags!: CinemaIdentityTag[];

  // Stamped in the transaction that makes this linked credit visible
  // (publish, restore, a persona linked on a visible title) so the owners get
  // one credit notice. A new `personaId` clears it.
  @Column({ type: 'timestamptz', nullable: true })
  ownersNotifiedAt!: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
