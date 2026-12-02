import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';
import type { UploadKind } from '../upload-kinds';

/**
 * SEC-136: the member an owner-free member avatar key
 * (`member-avatars/<uuid>/<uuid><ext>`) belongs to.
 *
 * The key carries no owner segment, so this row is what the storage layer
 * reads in its place, the same model `persona_storage_keys` follows:
 * - `GET /files/*` serves the key only while a row names it, and withholds
 *   it while its owner is suspended;
 * - `POST /uploads/confirm` and `POST /uploads/crop` accept it from its
 *   owner only;
 * - erasure, the Art. 20 export, My uploads and the admin media console find
 *   a member's owner-free avatars through `user_id`.
 *
 * `user_id` is set null when that account is erased: erasure keeps an
 * object that a surviving row still references, and the row keeps serving
 * it with no owner. `legacy_key` is the `avatars/<userId>/...` key the
 * re-key CLI copied the bytes from, so a resumed run reuses the row; it is
 * unique while set and cleared once the old object is deleted. Neither id
 * reaches a public response. Migration `1841535000000-AddMemberStorageKeys`.
 */
@Entity('member_storage_keys')
export class MemberStorageKey {
  /** Bare owner-free key, e.g. `member-avatars/<uuid>/<uuid>.jpg`. */
  @PrimaryColumn({
    type: 'varchar',
    primaryKeyConstraintName: 'PK_member_storage_keys',
  })
  storageKey!: string;

  /** The member whose upload these bytes are. */
  @Index('IDX_member_storage_keys_user_id')
  @Column({ type: 'uuid', nullable: true })
  userId!: string | null;

  @ManyToOne(() => User, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({
    name: 'user_id',
    foreignKeyConstraintName: 'FK_member_storage_keys_user',
  })
  user?: User | null;

  /** The upload kind the bytes were stored as (`avatar` today), so My
   *  uploads and the export can label the object. */
  @Column({ type: 'varchar', length: 40 })
  uploadKind!: UploadKind;

  /** The legacy `avatars/<userId>/...` key the re-key CLI copied from, while
   *  that object still exists. Null for a fresh upload. */
  @Index('UQ_member_storage_keys_legacy_key', {
    unique: true,
    where: '"legacy_key" IS NOT NULL',
  })
  @Column({ type: 'varchar', nullable: true })
  legacyKey!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
