import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EventRsvp } from '../events/entities/event-rsvp.entity';
import { Event } from '../events/entities/event.entity';
import { EventsModule } from '../events/events.module';
import { User } from '../users/entities/user.entity';
import { CalendarFeedController } from './calendar-feed.controller';
import { CalendarFeedService } from './calendar-feed.service';
import { CalendarFeedTokenService } from './calendar-feed-token.service';
import { CalendarFeedToken } from './entities/calendar-feed-token.entity';

/**
 * "Subscribe to your feed" (MyEvents `CalendarSubscribe`) — a signed, public
 * ICS feed of a member's going/maybe events. Its own module, read-only over
 * `Event`/`EventRsvp` (re-registering `TypeOrmModule.forFeature` for the same
 * entities here is fine: TypeORM repositories aren't module-exclusive). It
 * imports `EventsModule` for `EventReadScopeService`, the `calendarFeed`
 * surface; only `AppModule` imports this module, so that closes no cycle.
 *
 * Owns `calendar_feed_tokens` (`AddCalendarFeedTokens1793510000000`): the feed
 * credential is now a stored, per-member, revocable random token rather than an
 * HMAC of the member's user id — see `CalendarFeedTokenService`.
 *
 * ENG-482: the feed drops a taken-down gathering through that same scope:
 * the takedown fact of the `calendarFeed` row in `EVENT_READ_SURFACES`
 * (`src/events/event-read-surfaces.ts`).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Event, EventRsvp, CalendarFeedToken, User]),
    EventsModule,
  ],
  controllers: [CalendarFeedController],
  providers: [CalendarFeedService, CalendarFeedTokenService],
})
export class CalendarFeedModule {}
