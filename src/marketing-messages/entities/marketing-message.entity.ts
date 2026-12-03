import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * One piece of admin-curated outreach copy (a pitch, an introduction to paste
 * into a group chat). Staff edit the title, a usage note and the English and
 * Portuguese texts at `/admin/marketing-messages`. A message may have only one
 * language filled in, but never neither (enforced by
 * `MarketingMessagesService`). Ordered by `position`.
 */
@Entity('marketing_messages')
@Index('IDX_marketing_messages_position', ['position'])
export class MarketingMessage {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar' })
  title!: string;

  @Column({ type: 'varchar', nullable: true })
  usageNote!: string | null;

  @Column({ type: 'text', nullable: true })
  bodyEn!: string | null;

  @Column({ type: 'text', nullable: true })
  bodyPt!: string | null;

  @Column({ type: 'int', default: 0 })
  position!: number;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
