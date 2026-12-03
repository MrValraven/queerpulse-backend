import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConnectionsService } from '../connections/connections.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { EventCohostInvitesService } from './event-cohost-invites.service';
import {
  EventCohostInvite,
  EventCohostInviteStatus,
} from './entities/event-cohost-invite.entity';
import { EventRsvp } from './entities/event-rsvp.entity';
import { Event, EventStatus } from './entities/event.entity';
import { EVENT_COHOST_INVITED } from './event.events';
import { EventsService } from './events.service';

interface InsertBuilderMock {
  insert: jest.Mock;
  into: jest.Mock;
  values: jest.Mock;
  orIgnore: jest.Mock;
  returning: jest.Mock;
  execute: jest.Mock;
}

describe('EventCohostInvitesService', () => {
  let service: EventCohostInvitesService;
  let invites: {
    findOne: jest.Mock;
    save: jest.Mock<EventCohostInvite, [EventCohostInvite]>;
    createQueryBuilder: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let insertBuilder: InsertBuilderMock;
  let events: { findOne: jest.Mock; count: jest.Mock };
  let rsvps: { count: jest.Mock };
  let profiles: { findOne: jest.Mock };
  let usersService: { findById: jest.Mock };
  let eventsService: {
    isOrganizer: jest.Mock;
    addCohostByUserId: jest.Mock;
    isTakenDown: jest.Mock;
  };
  let blockFilter: { isBlockedEitherWay: jest.Mock };
  let connectionsService: { visibleMutualCountsByUserIds: jest.Mock };
  let emitter: { emit: jest.Mock };

  beforeEach(async () => {
    insertBuilder = {
      insert: jest.fn(),
      into: jest.fn(),
      values: jest.fn(),
      orIgnore: jest.fn(),
      returning: jest.fn(),
      execute: jest.fn(),
    };
    insertBuilder.insert.mockReturnValue(insertBuilder);
    insertBuilder.into.mockReturnValue(insertBuilder);
    insertBuilder.values.mockReturnValue(insertBuilder);
    insertBuilder.orIgnore.mockReturnValue(insertBuilder);
    insertBuilder.returning.mockReturnValue(insertBuilder);

    invites = {
      findOne: jest.fn(),
      save: jest.fn((invite: EventCohostInvite) => invite),
      createQueryBuilder: jest.fn(() => insertBuilder),
      // `respond` writes the invite status and the cohost roster row in ONE
      // transaction. The stub runs the callback with a manager whose `save`
      // delegates to the same repository mock, so the assertions below are
      // unchanged by the transaction.
      manager: {
        transaction: jest.fn(
          async (runInTransaction: (manager: unknown) => Promise<unknown>) =>
            runInTransaction({
              save: (_entity: unknown, entityLike: EventCohostInvite) =>
                invites.save(entityLike),
            }),
        ),
      },
    };
    events = { findOne: jest.fn(), count: jest.fn().mockResolvedValue(0) };
    rsvps = { count: jest.fn().mockResolvedValue(0) };
    profiles = { findOne: jest.fn() };
    usersService = { findById: jest.fn() };
    // The inviter organises; the invitee holds no seat yet. Tests that need
    // another answer override `isOrganizer` per case.
    eventsService = {
      isOrganizer: jest.fn((_eventId: string, userId: string) =>
        Promise.resolve(userId === 'host-1' || userId === 'cohost-1'),
      ),
      addCohostByUserId: jest.fn().mockResolvedValue(undefined),
      isTakenDown: jest.fn().mockResolvedValue(false),
    };
    blockFilter = { isBlockedEitherWay: jest.fn().mockResolvedValue(false) };
    connectionsService = {
      visibleMutualCountsByUserIds: jest.fn().mockResolvedValue(new Map()),
    };
    emitter = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventCohostInvitesService,
        { provide: getRepositoryToken(EventCohostInvite), useValue: invites },
        { provide: getRepositoryToken(Event), useValue: events },
        { provide: getRepositoryToken(EventRsvp), useValue: rsvps },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: UsersService, useValue: usersService },
        { provide: EventsService, useValue: eventsService },
        { provide: ConnectionsService, useValue: connectionsService },
        { provide: EventEmitter2, useValue: emitter },
        { provide: BlockFilterService, useValue: blockFilter },
      ],
    }).compile();
    service = module.get(EventCohostInvitesService);
  });

  // A published event, hosted by `host-1`, starting tomorrow.
  const liveEvent = (overrides: Record<string, unknown> = {}) => ({
    id: 'e1',
    slug: 'x',
    hostId: 'host-1',
    status: EventStatus.Published,
    startAt: new Date(Date.now() + 86_400_000),
    endAt: null,
    ...overrides,
  });

  const sendTo = (inviterId: string, inviteeSlug = 'sofia') =>
    service.createInvite('x', inviterId, {
      inviteeSlug,
      role: 'greeter',
      commitment: 'light',
    });

  async function captureRejection(
    attempt: Promise<unknown>,
  ): Promise<HttpException> {
    try {
      await attempt;
    } catch (error) {
      return error as HttpException;
    }
    throw new Error('expected a rejection');
  }

  const expectSameAnswer = (
    actual: HttpException,
    expected: HttpException,
  ): void => {
    expect(actual.constructor).toBe(expected.constructor);
    expect(actual.getStatus()).toBe(expected.getStatus());
    expect(actual.getResponse()).toEqual(expected.getResponse());
  };

  const codeOf = (error: HttpException): unknown =>
    (error.getResponse() as { code?: unknown }).code;

  describe('createInvite', () => {
    it('rejects a non-organizer inviter', async () => {
      events.findOne.mockResolvedValue(liveEvent());
      eventsService.isOrganizer.mockResolvedValue(false);
      await expect(
        service.createInvite('x', 'not-organizer', {
          inviteeSlug: 'sofia',
          role: 'greeter',
          commitment: 'light',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects inviting yourself', async () => {
      events.findOne.mockResolvedValue(liveEvent());
      profiles.findOne.mockResolvedValue({ userId: 'host-1', slug: 'sofia' });
      await expect(
        service.createInvite('x', 'host-1', {
          inviteeSlug: 'sofia',
          role: 'greeter',
          commitment: 'light',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    // SEC-117: suspended, deactivated and blocked members all answer exactly
    // like a slug no member holds.
    describe('hidden invitees answer like an unknown slug', () => {
      let unknownSlugError: HttpException;

      beforeEach(async () => {
        events.findOne.mockResolvedValue(liveEvent());
        profiles.findOne.mockResolvedValue(null);
        unknownSlugError = await captureRejection(sendTo('host-1', 'nobody'));
        profiles.findOne.mockResolvedValue({ userId: 'u2', slug: 'sofia' });
        usersService.findById.mockResolvedValue({
          id: 'u2',
          status: UserStatus.Active,
        });
      });

      it('starts from a 404', () => {
        expect(unknownSlugError).toBeInstanceOf(NotFoundException);
      });

      it.each([UserStatus.Deactivated, UserStatus.Suspended])(
        'answers a %s invitee like an unknown slug',
        async (status) => {
          usersService.findById.mockResolvedValue({ id: 'u2', status });
          expectSameAnswer(
            await captureRejection(sendTo('host-1')),
            unknownSlugError,
          );
          expect(insertBuilder.execute).not.toHaveBeenCalled();
        },
      );

      it('answers a block with the inviter like an unknown slug', async () => {
        blockFilter.isBlockedEitherWay.mockResolvedValue(true);
        expectSameAnswer(
          await captureRejection(sendTo('host-1')),
          unknownSlugError,
        );
        expect(blockFilter.isBlockedEitherWay).toHaveBeenCalledWith(
          'host-1',
          'u2',
        );
        expect(insertBuilder.execute).not.toHaveBeenCalled();
      });

      it('answers a block with the host like an unknown slug when a co-host invites', async () => {
        blockFilter.isBlockedEitherWay.mockImplementation(
          (firstUserId: string) => Promise.resolve(firstUserId === 'host-1'),
        );
        expectSameAnswer(
          await captureRejection(sendTo('cohost-1')),
          unknownSlugError,
        );
        expect(blockFilter.isBlockedEitherWay).toHaveBeenCalledWith(
          'host-1',
          'u2',
        );
      });
    });

    describe('events that take no new co-hosts', () => {
      beforeEach(() => {
        profiles.findOne.mockResolvedValue({ userId: 'u2', slug: 'sofia' });
        usersService.findById.mockResolvedValue({
          id: 'u2',
          status: UserStatus.Active,
        });
      });

      it('names a cancelled event', async () => {
        events.findOne.mockResolvedValue(
          liveEvent({ status: EventStatus.Cancelled }),
        );
        const error = await captureRejection(sendTo('host-1'));
        expect(codeOf(error)).toBe('cohost_invite_event_cancelled');
        expect(insertBuilder.execute).not.toHaveBeenCalled();
      });

      it('names a taken down event', async () => {
        events.findOne.mockResolvedValue(liveEvent());
        eventsService.isTakenDown.mockResolvedValue(true);
        const error = await captureRejection(sendTo('host-1'));
        expect(codeOf(error)).toBe('cohost_invite_event_taken_down');
      });

      it('names an event that already happened', async () => {
        events.findOne.mockResolvedValue(
          liveEvent({ startAt: new Date(Date.now() - 86_400_000) }),
        );
        const error = await captureRejection(sendTo('host-1'));
        expect(codeOf(error)).toBe('cohost_invite_event_ended');
      });
    });

    describe('invitees already on the roster', () => {
      beforeEach(() => {
        events.findOne.mockResolvedValue(liveEvent());
      });

      it('names the host when a co-host invites them', async () => {
        profiles.findOne.mockResolvedValue({ userId: 'host-1', slug: 'anika' });
        usersService.findById.mockResolvedValue({
          id: 'host-1',
          status: UserStatus.Active,
        });
        const error = await captureRejection(sendTo('cohost-1', 'anika'));
        expect(codeOf(error)).toBe('cohost_invite_invitee_is_host');
      });

      it('names a member who already co-hosts', async () => {
        profiles.findOne.mockResolvedValue({ userId: 'cohost-1', slug: 'li' });
        usersService.findById.mockResolvedValue({
          id: 'cohost-1',
          status: UserStatus.Active,
        });
        const error = await captureRejection(sendTo('host-1', 'li'));
        expect(codeOf(error)).toBe('cohost_invite_already_cohost');
        expect(insertBuilder.execute).not.toHaveBeenCalled();
      });
    });

    it('inserts, emits EVENT_COHOST_INVITED, and returns the pending invite', async () => {
      events.findOne.mockResolvedValue(liveEvent({ slug: 'pride-picnic' }));
      profiles.findOne.mockResolvedValue({ userId: 'u2', slug: 'sofia' });
      usersService.findById.mockResolvedValue({
        id: 'u2',
        status: UserStatus.Active,
      });
      insertBuilder.execute.mockResolvedValue({ raw: [{ id: 'inv-1' }] });

      const result = await service.createInvite('pride-picnic', 'host-1', {
        inviteeSlug: 'sofia',
        role: 'greeter',
        commitment: 'light',
      });

      expect(result).toEqual({
        id: 'inv-1',
        status: EventCohostInviteStatus.Pending,
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        EVENT_COHOST_INVITED,
        expect.objectContaining({
          eventId: 'e1',
          eventSlug: 'pride-picnic',
          inviteId: 'inv-1',
          inviterId: 'host-1',
          inviteeId: 'u2',
        }),
      );
    });

    it('throws Conflict when the insert is skipped by the unique constraint', async () => {
      events.findOne.mockResolvedValue(liveEvent());
      profiles.findOne.mockResolvedValue({ userId: 'u2', slug: 'sofia' });
      usersService.findById.mockResolvedValue({
        id: 'u2',
        status: UserStatus.Active,
      });
      insertBuilder.execute.mockResolvedValue({ raw: [] });

      const error = await captureRejection(sendTo('host-1'));
      expect(error.getStatus()).toBe(409);
      expect(codeOf(error)).toBe('cohost_invite_already_pending');
      expect(error.message).toBe(
        'An invite is already pending for this member',
      );
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('getById', () => {
    it('rejects a viewer who is neither inviter nor invitee', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        inviterId: 'host-1',
        inviteeId: 'u2',
      });
      await expect(service.getById('inv-1', 'stranger')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('builds the detail view for the invitee', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        eventId: 'e1',
        inviterId: 'host-1',
        inviteeId: 'u2',
        role: 'greeter',
        commitment: 'light',
        message: null,
        replyByDate: null,
        status: EventCohostInviteStatus.Pending,
        createdAt: new Date('2026-08-01T00:00:00Z'),
      });
      events.findOne.mockResolvedValue({
        id: 'e1',
        slug: 'pride-picnic',
        title: 'Pride Picnic',
        startAt: new Date('2026-09-01T18:00:00Z'),
        endAt: null,
        timezone: 'Europe/Lisbon',
        venue: 'Park',
        isOnline: false,
        hostId: 'host-1',
        showAttendeeCount: true,
      });
      profiles.findOne.mockResolvedValue({
        userId: 'host-1',
        slug: 'anika',
        firstName: 'Anika',
        lastName: 'Kovac',
        avatarUrl: null,
      });
      events.count.mockResolvedValue(14);
      rsvps.count.mockResolvedValueOnce(22).mockResolvedValueOnce(4);
      connectionsService.visibleMutualCountsByUserIds.mockResolvedValue(
        new Map([['host-1', 11]]),
      );

      const result = await service.getById('inv-1', 'u2');

      expect(result.inviter.hostedEventsCount).toBe(14);
      expect(result.inviter.mutualConnectionsCount).toBe(11);
      expect(result.event.goingCount).toBe(22);
      expect(result.event.waitlistCount).toBe(4);
      expect(result.status).toBe(EventCohostInviteStatus.Pending);
    });

    describe('when the host hid the attendee count', () => {
      const hiddenCountEvent = {
        id: 'e1',
        slug: 'pride-picnic',
        title: 'Pride Picnic',
        startAt: new Date('2026-09-01T18:00:00Z'),
        endAt: null,
        timezone: 'Europe/Lisbon',
        venue: 'Park',
        isOnline: false,
        hostId: 'host-1',
        showAttendeeCount: false,
      };
      const inviteRow = (
        overrides: Partial<{ inviterId: string; status: string }> = {},
      ) => ({
        id: 'inv-1',
        eventId: 'e1',
        inviterId: 'host-1',
        inviteeId: 'u2',
        role: 'greeter',
        commitment: 'light',
        message: null,
        replyByDate: null,
        status: EventCohostInviteStatus.Pending,
        createdAt: new Date('2026-08-01T00:00:00Z'),
        ...overrides,
      });

      beforeEach(() => {
        events.findOne.mockResolvedValue(hiddenCountEvent);
        profiles.findOne.mockResolvedValue({
          userId: 'host-1',
          slug: 'anika',
          firstName: 'Anika',
          lastName: 'Kovac',
          avatarUrl: null,
        });
        rsvps.count.mockResolvedValueOnce(22).mockResolvedValueOnce(4);
      });

      it('withholds both tallies from the pending invitee', async () => {
        invites.findOne.mockResolvedValue(inviteRow());
        eventsService.isOrganizer.mockResolvedValue(false);

        const result = await service.getById('inv-1', 'u2');

        expect(result.event.goingCount).toBeNull();
        expect(result.event.waitlistCount).toBeNull();
        expect(rsvps.count).not.toHaveBeenCalled();
        expect(eventsService.isOrganizer).toHaveBeenCalledTimes(1);
        expect(eventsService.isOrganizer).toHaveBeenCalledWith('e1', 'u2');
      });

      it('keeps withholding them after the invitee declined', async () => {
        invites.findOne.mockResolvedValue(
          inviteRow({ status: EventCohostInviteStatus.Declined }),
        );
        eventsService.isOrganizer.mockResolvedValue(false);

        const result = await service.getById('inv-1', 'u2');

        expect(result.event.goingCount).toBeNull();
        expect(result.event.waitlistCount).toBeNull();
      });

      it('shows the real tallies to the host without an organiser lookup', async () => {
        invites.findOne.mockResolvedValue(inviteRow());

        const result = await service.getById('inv-1', 'host-1');

        expect(result.event.goingCount).toBe(22);
        expect(result.event.waitlistCount).toBe(4);
        expect(eventsService.isOrganizer).not.toHaveBeenCalled();
      });

      it('shows the real tallies to a co-host who sent the invite', async () => {
        invites.findOne.mockResolvedValue(inviteRow({ inviterId: 'cohost-1' }));
        eventsService.isOrganizer.mockResolvedValue(true);

        const result = await service.getById('inv-1', 'cohost-1');

        expect(result.event.goingCount).toBe(22);
        expect(result.event.waitlistCount).toBe(4);
        expect(eventsService.isOrganizer).toHaveBeenCalledWith(
          'e1',
          'cohost-1',
        );
      });
    });

    it('skips the organiser lookup when the count is public', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        eventId: 'e1',
        inviterId: 'host-1',
        inviteeId: 'u2',
        status: EventCohostInviteStatus.Pending,
      });
      events.findOne.mockResolvedValue({
        id: 'e1',
        hostId: 'host-1',
        showAttendeeCount: true,
      });
      profiles.findOne.mockResolvedValue({ userId: 'host-1', slug: 'anika' });
      rsvps.count.mockResolvedValueOnce(9).mockResolvedValueOnce(1);

      const result = await service.getById('inv-1', 'u2');

      expect(result.event.goingCount).toBe(9);
      expect(result.event.waitlistCount).toBe(1);
      expect(eventsService.isOrganizer).not.toHaveBeenCalled();
    });
  });

  describe('respond', () => {
    it('rejects a non-invitee', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        inviteeId: 'u2',
        status: EventCohostInviteStatus.Pending,
      });
      await expect(
        service.respond('inv-1', 'intruder', 'accept'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a non-pending invite', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        inviteeId: 'u2',
        status: EventCohostInviteStatus.Accepted,
      });
      await expect(
        service.respond('inv-1', 'u2', 'accept'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('accept adds the cohost via EventsService.addCohostByUserId', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        eventId: 'e1',
        inviterId: 'host-1',
        inviteeId: 'u2',
        status: EventCohostInviteStatus.Pending,
      });
      events.findOne.mockResolvedValue(liveEvent());
      const result = await service.respond('inv-1', 'u2', 'accept');
      expect(result.status).toBe(EventCohostInviteStatus.Accepted);
      expect(eventsService.addCohostByUserId).toHaveBeenCalledWith(
        'e1',
        'u2',
        expect.anything(),
      );
    });

    // SEC-117: the accept-time recheck.
    describe('accept recheck', () => {
      const pendingInvite = () => ({
        id: 'inv-1',
        eventId: 'e1',
        inviterId: 'host-1',
        inviteeId: 'u2',
        status: EventCohostInviteStatus.Pending,
      });

      it('answers a block that appeared since the send like a missing invite', async () => {
        invites.findOne.mockResolvedValue(null);
        const missingInviteError = await captureRejection(
          service.respond('inv-1', 'u2', 'accept'),
        );

        invites.findOne.mockResolvedValue(pendingInvite());
        events.findOne.mockResolvedValue(liveEvent());
        blockFilter.isBlockedEitherWay.mockResolvedValue(true);
        const blockedError = await captureRejection(
          service.respond('inv-1', 'u2', 'accept'),
        );

        expectSameAnswer(blockedError, missingInviteError);
        expect(eventsService.addCohostByUserId).not.toHaveBeenCalled();
        expect(invites.save).not.toHaveBeenCalled();
      });

      it('names a cancelled event', async () => {
        invites.findOne.mockResolvedValue(pendingInvite());
        events.findOne.mockResolvedValue(
          liveEvent({ status: EventStatus.Cancelled }),
        );
        const error = await captureRejection(
          service.respond('inv-1', 'u2', 'accept'),
        );
        expect(codeOf(error)).toBe('cohost_invite_event_cancelled');
        expect(eventsService.addCohostByUserId).not.toHaveBeenCalled();
      });

      it('names a taken down event', async () => {
        invites.findOne.mockResolvedValue(pendingInvite());
        events.findOne.mockResolvedValue(liveEvent());
        eventsService.isTakenDown.mockResolvedValue(true);
        const error = await captureRejection(
          service.respond('inv-1', 'u2', 'accept'),
        );
        expect(codeOf(error)).toBe('cohost_invite_event_taken_down');
      });

      it('still lets the invitee decline across a block', async () => {
        invites.findOne.mockResolvedValue(pendingInvite());
        blockFilter.isBlockedEitherWay.mockResolvedValue(true);
        const result = await service.respond('inv-1', 'u2', 'decline');
        expect(result.status).toBe(EventCohostInviteStatus.Declined);
      });
    });

    it('decline does not add a cohost', async () => {
      invites.findOne.mockResolvedValue({
        id: 'inv-1',
        eventId: 'e1',
        inviteeId: 'u2',
        status: EventCohostInviteStatus.Pending,
      });
      const result = await service.respond('inv-1', 'u2', 'decline');
      expect(result.status).toBe(EventCohostInviteStatus.Declined);
      expect(eventsService.addCohostByUserId).not.toHaveBeenCalled();
    });
  });
});
