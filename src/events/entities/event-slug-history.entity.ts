import {
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  Column,
} from 'typeorm';
import { Event } from './event.entity';

/**
 * A link an event used to answer to. Renaming an event gives it a new slug
 * built from the new title (`EventsService.applyUpdate`), and its previous
 * slug is kept here so every link already shared keeps working:
 * `EventsService.loadEventOr404` falls back to this table when no event holds
 * the slug, and the detail it returns carries the CURRENT slug, which the
 * frontend redirects to.
 *
 * `slug` is the primary key, so one old link names exactly one event, and
 * `generateUniqueSlug` treats every slug in this table as taken, so a new
 * event can never take over another event's old link. When an event is
 * renamed back to a title it used before, its row for that slug is deleted
 * (the slug is live again on `events`). Deleting the event cascades.
 */
@Entity('event_slug_history')
export class EventSlugHistory {
  @PrimaryColumn({ type: 'varchar' })
  slug!: string;

  @Index('IDX_event_slug_history_event_id')
  @Column({ type: 'uuid' })
  eventId!: string;

  @ManyToOne(() => Event, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'event_id' })
  event!: Event;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;
}
