import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { Subprofile } from '../../subprofiles/entities/subprofile.entity';
import type { CinemaCuratorRole } from '../cinema.constants';
import { CinemaCollection } from './cinema-collection.entity';

/**
 * A persona credited as curator of a Cinema collection, once per collection,
 * in `position` order. Member reads show only curators whose persona passes
 * `listenablePersonaSql`. Deleting the persona deletes the row. Migration
 * `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_collection_curators')
@Unique('UQ_cinema_collection_curators_collection_persona', [
  'collectionId',
  'personaId',
])
@Index('IDX_cinema_collection_curators_persona_id', { synchronize: false })
export class CinemaCollectionCurator {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_collection_curators',
  })
  id!: string;

  @Column({ type: 'uuid' })
  collectionId!: string;

  @ManyToOne(() => CinemaCollection, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'collection_id',
    foreignKeyConstraintName: 'FK_cinema_collection_curators_collection',
  })
  collection?: CinemaCollection;

  @Column({ type: 'uuid' })
  personaId!: string;

  @ManyToOne(() => Subprofile, { onDelete: 'CASCADE', onUpdate: 'CASCADE' })
  @JoinColumn({
    name: 'persona_id',
    foreignKeyConstraintName: 'FK_cinema_collection_curators_persona',
  })
  persona?: Subprofile;

  @Column({ type: 'varchar', length: 16 })
  role!: CinemaCuratorRole;

  @Column({ type: 'integer' })
  position!: number;
}
