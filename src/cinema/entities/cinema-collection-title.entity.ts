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
import { CinemaCollection } from './cinema-collection.entity';
import { CinemaTitle } from './cinema-title.entity';

/**
 * A title placed in a Cinema collection, once per collection, in `position`
 * order, with an optional "why this film" note signed by a curator persona.
 * Member reads drop titles that fail `visibleCinemaTitleSql`. Migration
 * `AddCinemaV1_1841100000000`.
 */
@Entity('cinema_collection_titles')
@Unique('UQ_cinema_collection_titles_collection_title', [
  'collectionId',
  'titleId',
])
@Index('IDX_cinema_collection_titles_collection_position', {
  synchronize: false,
})
@Index('IDX_cinema_collection_titles_title_id', { synchronize: false })
@Index('IDX_cinema_collection_titles_why_curator', { synchronize: false })
export class CinemaCollectionTitle {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'PK_cinema_collection_titles',
  })
  id!: string;

  @Column({ type: 'uuid' })
  collectionId!: string;

  @ManyToOne(() => CinemaCollection, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'collection_id',
    foreignKeyConstraintName: 'FK_cinema_collection_titles_collection',
  })
  collection?: CinemaCollection;

  @Column({ type: 'uuid' })
  titleId!: string;

  @ManyToOne(() => CinemaTitle, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'title_id',
    foreignKeyConstraintName: 'FK_cinema_collection_titles_title',
  })
  title?: CinemaTitle;

  @Column({ type: 'integer' })
  position!: number;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  whyNote!: string | null;

  @Column({ type: 'uuid', nullable: true })
  whyCuratorPersonaId!: string | null;

  @ManyToOne(() => Subprofile, {
    nullable: true,
    onDelete: 'SET NULL',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'why_curator_persona_id',
    foreignKeyConstraintName: 'FK_cinema_collection_titles_why_curator',
  })
  whyCuratorPersona?: Subprofile | null;
}
