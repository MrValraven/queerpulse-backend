import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ConnectionsService } from '../connections/connections.service';
import { Event, EventStatus } from '../events/entities/event.entity';
import { EventAudienceGateService } from '../events/event-audience-gate.service';
import { EventsService } from '../events/events.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { EventMatchConfig } from './entities/event-match-config.entity';
import { EventMatchEntry } from './entities/event-match-entry.entity';
import {
  GoTogetherEligibilityService,
  type MemberBlocker,
} from './go-together-eligibility.service';
import { GoTogetherEntryService } from './go-together-entry.service';
import { GoTogetherHostService } from './go-together-host.service';
import { GoTogetherProfileService } from './go-together-profile.service';

async function expectRejection(
  pending: Promise<unknown>,
  expectedClass: new (...args: never[]) => HttpException,
  body: Record<string, unknown>,
): Promise<HttpException> {
  const caught: unknown = await pending.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(expectedClass);
  expect((caught as HttpException).getResponse()).toMatchObject(body);
  return caught as HttpException;
}

/** True when every plain field in `where` equals the row's value. */
function matchesWhere(row: object, where: Record<string, unknown>): boolean {
  const fields = row as Record<string, unknown>;
  return Object.entries(where).every(
    ([field, expected]) => fields[field] === expected,
  );
}

describe('GoTogetherEntryService', () => {
  const event = {
    id: 'event-1',
    slug: 'picnic',
    title: 'Picnic in the park',
    hostId: 'host-1',
    status: EventStatus.Published,
    startAt: new Date('2026-10-10T20:00:00Z'),
  } as Event;
  const config = {
    eventId: 'event-1',
    enabled: true,
    cutoffAt: new Date('2026-10-08T20:00:00Z'),
    hostQuestions: [
      {
        id: 'q1',
        prompt: 'Coffee or tea?',
        options: [
          { id: 'o1', label: 'Coffee' },
          { id: 'o2', label: 'Tea' },
        ],
      },
    ],
    meetingPointNote: null,
    matchedAt: null,
    lateGroupAt: null,
    feedbackPromptedAt: null,
    runCount: 0,
  } as EventMatchConfig;
  const friendProfile = {
    userId: 'friend',
    slug: 'friend-slug',
    firstName: 'Rita',
    lastName: 'Silva',
    pronouns: 'she/her',
    avatarUrl: null,
    photoVisible: true,
  } as Profile;

  let entryRows: Partial<EventMatchEntry>[];
  let service: GoTogetherEntryService;
  let entries: {
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let profiles: { findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  /** The config row as the post-write `FOR SHARE` re-read sees it. */
  let lockedConfigs: { findOne: jest.Mock };
  let eligibility: { eventBlocker: jest.Mock; memberBlockers: jest.Mock };
  let host: { effectiveConfig: jest.Mock; ensureConfigRow: jest.Mock };
  let profileService: {
    findUsable: jest.Mock;
    touchUsed: jest.Mock;
    getMine: jest.Mock;
  };
  let connections: { areConnected: jest.Mock };
  let notifications: { create: jest.Mock };
  let blockFilter: { isBlockedEitherWay: jest.Mock };

  beforeEach(async () => {
    entryRows = [];
    entries = {
      findOne: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          entryRows.find((row) => matchesWhere(row, where)) ?? null,
        ),
      ),
      create: jest.fn((row: Partial<EventMatchEntry>) => ({ ...row })),
      save: jest.fn((row: EventMatchEntry) => Promise.resolve(row)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    profiles = {
      findOne: jest.fn(({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          matchesWhere(friendProfile, where) ? friendProfile : null,
        ),
      ),
    };
    lockedConfigs = { findOne: jest.fn().mockResolvedValue(config) };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === EventMatchConfig ? lockedConfigs : entries,
    };
    dataSource = {
      transaction: jest.fn((work: (inner: typeof manager) => unknown) =>
        work(manager),
      ),
    };
    eligibility = {
      eventBlocker: jest.fn().mockReturnValue(null),
      memberBlockers: jest.fn().mockResolvedValue(new Map()),
    };
    host = {
      effectiveConfig: jest.fn().mockResolvedValue(config),
      ensureConfigRow: jest.fn().mockResolvedValue(config),
    };
    profileService = {
      findUsable: jest.fn().mockResolvedValue({ userId: 'me' }),
      touchUsed: jest.fn().mockResolvedValue(undefined),
      getMine: jest
        .fn()
        .mockResolvedValue({ questionnaireVersion: 1, needsRefresh: false }),
    };
    connections = { areConnected: jest.fn().mockResolvedValue(true) };
    notifications = { create: jest.fn().mockResolvedValue(null) };
    blockFilter = { isBlockedEitherWay: jest.fn().mockResolvedValue(false) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        GoTogetherEntryService,
        {
          provide: getRepositoryToken(Event),
          useValue: { findOne: jest.fn().mockResolvedValue(event) },
        },
        { provide: getRepositoryToken(EventMatchEntry), useValue: entries },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: DataSource, useValue: dataSource },
        {
          provide: EventsService,
          useValue: { isOrganizer: jest.fn().mockResolvedValue(false) },
        },
        {
          provide: EventAudienceGateService,
          useValue: { assertViewable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: GoTogetherEligibilityService, useValue: eligibility },
        { provide: GoTogetherHostService, useValue: host },
        { provide: GoTogetherProfileService, useValue: profileService },
        { provide: ConnectionsService, useValue: connections },
        { provide: NotificationsService, useValue: notifications },
        { provide: BlockFilterService, useValue: blockFilter },
      ],
    }).compile();
    service = moduleRef.get(GoTogetherEntryService);
  });

  it('creates a waiting solo entry with the parsed host answers and marks the profile used', async () => {
    const card = await service.optIn('picnic', 'me', {
      mode: 'solo',
      hostAnswers: { q1: 'o2', stray: 'ignored' },
    });
    expect(host.ensureConfigRow).toHaveBeenCalledWith(event);
    expect(entries.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 'event-1',
        userId: 'me',
        status: 'waiting',
        pairPartnerId: null,
        pairStatus: 'none',
        hostAnswers: { q1: 'o2' },
        lens: null,
        lensConsentedAt: null,
      }),
    );
    expect(profileService.touchUsed).toHaveBeenCalledWith('me');
    expect(notifications.create).not.toHaveBeenCalled();
    expect(card.optInClosesAt).toBe('2026-10-10T14:00:00.000Z');
  });

  it('asks for the questionnaire when the member has no usable profile', async () => {
    profileService.findUsable.mockResolvedValue(null);
    await expectRejection(
      service.optIn('picnic', 'me', {
        mode: 'solo',
        hostAnswers: { q1: 'o1' },
      }),
      ConflictException,
      { code: 'GO_TOGETHER_PROFILE_NEEDED' },
    );
    expect(entries.save).not.toHaveBeenCalled();
    expect(profileService.touchUsed).not.toHaveBeenCalled();
  });

  it('requires consent before storing a group focus', async () => {
    await expectRejection(
      service.optIn('picnic', 'me', {
        mode: 'solo',
        hostAnswers: { q1: 'o1' },
        lens: 'queerPoc',
      }),
      BadRequestException,
      { code: 'GO_TOGETHER_LENS_CONSENT_REQUIRED' },
    );
    expect(entries.save).not.toHaveBeenCalled();
  });

  it('refuses a pair invite to a member who is not a connection', async () => {
    connections.areConnected.mockResolvedValue(false);
    await expectRejection(
      service.optIn('picnic', 'me', {
        mode: 'pair',
        partnerSlug: 'friend-slug',
        hostAnswers: { q1: 'o1' },
      }),
      ConflictException,
      { code: 'GO_TOGETHER_PARTNER_UNAVAILABLE' },
    );
    expect(connections.areConnected).toHaveBeenCalledWith('me', 'friend');
    expect(entries.save).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('stores a pending pair and invites the friend with the inviter as actor', async () => {
    await service.optIn('picnic', 'me', {
      mode: 'pair',
      partnerSlug: 'friend-slug',
      hostAnswers: { q1: 'o1' },
    });
    expect(entries.save).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'me',
        status: 'waiting',
        pairPartnerId: 'friend',
        pairStatus: 'pending',
      }),
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'friend',
      NotificationType.GoTogetherPairInvite,
      expect.objectContaining({
        eventId: 'event-1',
        eventSlug: 'picnic',
        eventTitle: 'Picnic in the park',
        actorId: 'me',
      }),
      'me',
    );
  });

  describe('pair invites answer the same whatever the friend RSVP (SEC-118)', () => {
    const pairOptIn = {
      mode: 'pair' as const,
      partnerSlug: 'friend-slug',
      hostAnswers: { q1: 'o1' },
    };

    /** Keeps saved rows so the card read after the write sees them. */
    function persistSaves(): void {
      entries.save.mockImplementation((row: EventMatchEntry) => {
        entryRows = entryRows.filter((stored) => stored.userId !== row.userId);
        entryRows.push(row);
        return Promise.resolve(row);
      });
    }

    function friendBlocker(blocker: MemberBlocker | null): void {
      eligibility.memberBlockers.mockImplementation(
        (_eventId: string, userIds: string[]) =>
          Promise.resolve(
            new Map(
              blocker && userIds.includes('friend')
                ? [['friend', blocker]]
                : [],
            ),
          ),
      );
    }

    it('returns the identical card for a friend who is going and one who is not', async () => {
      persistSaves();
      friendBlocker(null);
      const liveCard = await service.optIn('picnic', 'me', pairOptIn);
      expect(notifications.create).toHaveBeenCalledTimes(1);

      entryRows = [];
      notifications.create.mockClear();
      friendBlocker('notGoing');
      const dormantCard = await service.optIn('picnic', 'me', pairOptIn);

      expect(dormantCard).toEqual(liveCard);
      expect(dormantCard.pair).toMatchObject({
        partner: { slug: 'friend-slug' },
        status: 'pending',
        direction: 'sent',
      });
      // The dormant invite is stored but reaches the friend only once they
      // could answer it.
      expect(entries.save).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userId: 'me',
          pairPartnerId: 'friend',
          pairStatus: 'pending',
        }),
      );
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('stores a dormant invite to a friend who is already grouped', async () => {
      entryRows.push({
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: null,
        pairStatus: 'none',
        status: 'grouped',
        lens: null,
      });
      await service.optIn('picnic', 'me', pairOptIn);
      expect(entries.save).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'me',
          pairPartnerId: 'friend',
          pairStatus: 'pending',
        }),
      );
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('answers a block either way exactly like a member who is not a connection', async () => {
      connections.areConnected.mockResolvedValue(false);
      const notConnected = await expectRejection(
        service.optIn('picnic', 'me', pairOptIn),
        ConflictException,
        { code: 'GO_TOGETHER_PARTNER_UNAVAILABLE' },
      );
      connections.areConnected.mockResolvedValue(true);
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      const blocked = await expectRejection(
        service.optIn('picnic', 'me', pairOptIn),
        ConflictException,
        { code: 'GO_TOGETHER_PARTNER_UNAVAILABLE' },
      );
      expect(blocked.getStatus()).toBe(notConnected.getStatus());
      expect(blocked.getResponse()).toEqual(notConnected.getResponse());
      expect(entries.save).not.toHaveBeenCalled();
    });

    it('keeps an invite off the card of a member who cannot answer it yet', async () => {
      entryRows.push({
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: 'me',
        pairStatus: 'pending',
        status: 'waiting',
        lens: null,
      });
      eligibility.memberBlockers.mockResolvedValue(
        new Map([['me', 'notGoing']]),
      );
      const card = await service.card('picnic', 'me');
      expect(card.state).toBe('ineligible');
      expect(card.pair).toBeNull();
    });

    it('refuses an acceptance across a block as an invite that is no longer open', async () => {
      entryRows.push({
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: 'me',
        pairStatus: 'pending',
        status: 'waiting',
        lens: null,
      });
      blockFilter.isBlockedEitherWay.mockResolvedValue(true);
      await expect(
        service.acceptPair('picnic', 'me', { hostAnswers: { q1: 'o2' } }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  it('refuses to accept an invite with a different group focus than the inviter', async () => {
    entryRows.push({
      id: 'entry-friend',
      eventId: 'event-1',
      userId: 'friend',
      pairPartnerId: 'me',
      pairStatus: 'pending',
      status: 'waiting',
      lens: 'queerPoc',
    });
    await expectRejection(
      service.acceptPair('picnic', 'me', { hostAnswers: { q1: 'o1' } }),
      ConflictException,
      { code: 'GO_TOGETHER_LENS_MISMATCH' },
    );
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('accepts an invite by pointing both entries at each other', async () => {
    entryRows.push({
      id: 'entry-friend',
      eventId: 'event-1',
      userId: 'friend',
      pairPartnerId: 'me',
      pairStatus: 'pending',
      status: 'waiting',
      lens: null,
    });
    await service.acceptPair('picnic', 'me', { hostAnswers: { q1: 'o2' } });
    expect(dataSource.transaction).toHaveBeenCalled();
    expect(entries.save).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 'event-1',
        userId: 'me',
        status: 'waiting',
        pairPartnerId: 'friend',
        pairStatus: 'accepted',
        hostAnswers: { q1: 'o2' },
      }),
    );
    expect(entries.update).toHaveBeenCalledWith(
      { id: 'entry-friend', pairPartnerId: 'me', status: 'waiting' },
      { pairStatus: 'accepted' },
    );
    expect(profileService.touchUsed).toHaveBeenCalledWith('me');
  });

  it('keeps an accepted pair accepted on a re-opt-in with the same group focus', async () => {
    entryRows.push(
      {
        id: 'entry-me',
        eventId: 'event-1',
        userId: 'me',
        pairPartnerId: 'friend',
        pairStatus: 'accepted',
        status: 'waiting',
        lens: null,
      },
      {
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: 'me',
        pairStatus: 'accepted',
        status: 'waiting',
        lens: null,
      },
    );
    await service.optIn('picnic', 'me', {
      mode: 'pair',
      partnerSlug: 'friend-slug',
      hostAnswers: { q1: 'o2' },
    });
    expect(entries.save).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'me',
        pairPartnerId: 'friend',
        pairStatus: 'accepted',
        hostAnswers: { q1: 'o2' },
      }),
    );
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('refuses a re-opt-in that would give an accepted pair two group focuses', async () => {
    entryRows.push(
      {
        id: 'entry-me',
        eventId: 'event-1',
        userId: 'me',
        pairPartnerId: 'friend',
        pairStatus: 'accepted',
        status: 'waiting',
        lens: null,
      },
      {
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: 'me',
        pairStatus: 'accepted',
        status: 'waiting',
        lens: null,
      },
    );
    await expectRejection(
      service.optIn('picnic', 'me', {
        mode: 'pair',
        partnerSlug: 'friend-slug',
        hostAnswers: { q1: 'o1' },
        lens: 'queerPoc',
        lensConsent: true,
      }),
      ConflictException,
      { code: 'GO_TOGETHER_LENS_MISMATCH' },
    );
    expect(entries.save).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('treats a pair opt-in toward a friend who already invited the caller as accepting that invite', async () => {
    entryRows.push({
      id: 'entry-friend',
      eventId: 'event-1',
      userId: 'friend',
      pairPartnerId: 'me',
      pairStatus: 'pending',
      status: 'waiting',
      lens: null,
    });
    await service.optIn('picnic', 'me', {
      mode: 'pair',
      partnerSlug: 'friend-slug',
      hostAnswers: { q1: 'o1' },
    });
    expect(dataSource.transaction).toHaveBeenCalled();
    expect(entries.update).toHaveBeenCalledWith(
      { id: 'entry-friend', pairPartnerId: 'me', status: 'waiting' },
      { pairStatus: 'accepted' },
    );
    expect(entries.save).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'me',
        status: 'waiting',
        pairPartnerId: 'friend',
        pairStatus: 'accepted',
      }),
    );
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('refuses crossing invites with different group focuses', async () => {
    entryRows.push({
      id: 'entry-friend',
      eventId: 'event-1',
      userId: 'friend',
      pairPartnerId: 'me',
      pairStatus: 'pending',
      status: 'waiting',
      lens: 'womenFemmes',
    });
    await expectRejection(
      service.optIn('picnic', 'me', {
        mode: 'pair',
        partnerSlug: 'friend-slug',
        hostAnswers: { q1: 'o1' },
      }),
      ConflictException,
      { code: 'GO_TOGETHER_LENS_MISMATCH' },
    );
    expect(dataSource.transaction).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('sends a grouped member to Leave group', async () => {
    entryRows.push({
      id: 'entry-me',
      eventId: 'event-1',
      userId: 'me',
      status: 'grouped',
      pairStatus: 'none',
      pairPartnerId: null,
      groupId: 'group-1',
    });
    await expectRejection(service.withdraw('picnic', 'me'), ConflictException, {
      code: 'GO_TOGETHER_ALREADY_GROUPED',
    });
    expect(entries.save).not.toHaveBeenCalled();
  });

  it('withdraws a waiting accepted pair with its lens and puts the friend back to solo', async () => {
    entryRows.push({
      id: 'entry-me',
      eventId: 'event-1',
      userId: 'me',
      status: 'waiting',
      pairStatus: 'accepted',
      pairPartnerId: 'friend',
      lens: 'queerPoc',
      lensConsentedAt: new Date('2026-10-01T10:00:00Z'),
    });
    await service.withdraw('picnic', 'me');
    expect(entries.save).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'me',
        status: 'withdrawn',
        pairStatus: 'none',
        pairPartnerId: null,
        lens: null,
        lensConsentedAt: null,
      }),
    );
    expect(entries.update).toHaveBeenCalledWith(
      { eventId: 'event-1', userId: 'friend', pairPartnerId: 'me' },
      { pairStatus: 'none', pairPartnerId: null },
    );
  });

  it('refuses an ineligible member with a 403 that names the reason', async () => {
    eligibility.memberBlockers.mockResolvedValue(
      new Map([['me', 'notVerified']]),
    );
    const error = await expectRejection(
      service.optIn('picnic', 'me', {
        mode: 'solo',
        hostAnswers: { q1: 'o1' },
      }),
      ForbiddenException,
      { code: 'GO_TOGETHER_INELIGIBLE', reason: 'notVerified' },
    );
    expect(error.getStatus()).toBe(403);
    expect(entries.save).not.toHaveBeenCalled();
  });

  it('shows the matching time that applies after the gathering moved', async () => {
    host.effectiveConfig.mockResolvedValue({
      ...config,
      // Saved for an earlier date; the gathering now starts 2026-10-10 20:00.
      cutoffAt: new Date('2026-09-20T20:00:00Z'),
    });
    const movedCard = await service.card('picnic', 'me');
    expect(movedCard.cutoffAt).toBe('2026-10-03T20:00:00.000Z');

    host.effectiveConfig.mockResolvedValue(config);
    const unchangedCard = await service.card('picnic', 'me');
    expect(unchangedCard.cutoffAt).toBe('2026-10-08T20:00:00.000Z');
  });

  it('shows an incoming invite on the card with the friend as partner', async () => {
    entryRows.push({
      id: 'entry-friend',
      eventId: 'event-1',
      userId: 'friend',
      pairPartnerId: 'me',
      pairStatus: 'pending',
      status: 'waiting',
      lens: null,
    });
    const card = await service.card('picnic', 'me');
    expect(card.state).toBe('pairInvite');
    expect(card.pair).toEqual({
      partner: {
        slug: 'friend-slug',
        firstName: 'Rita',
        lastName: 'Silva',
        pronouns: 'she/her',
        avatarUrl: null,
      },
      status: 'pending',
      direction: 'received',
    });
    expect(card.profile).toEqual({ exists: true, needsRefresh: false });
  });

  describe('answering host questions again', () => {
    const editedConfig = {
      ...config,
      hostQuestions: [
        ...config.hostQuestions,
        {
          id: 'q2',
          prompt: 'Walk there together?',
          options: [
            { id: 'o1', label: 'Yes' },
            { id: 'o2', label: 'No' },
          ],
        },
      ],
    };

    beforeEach(() => {
      host.effectiveConfig.mockResolvedValue(editedConfig);
      lockedConfigs.findOne.mockResolvedValue(editedConfig);
      entryRows.push({
        id: 'entry-me',
        eventId: 'event-1',
        userId: 'me',
        status: 'waiting',
        pairStatus: 'none',
        pairPartnerId: null,
        // q2 was added after this member opted in.
        hostAnswers: { q1: 'o2' },
        lens: null,
      });
    });

    it('lists the questions a waiting member has to answer again on the card', async () => {
      const card = await service.card('picnic', 'me');
      expect(card.state).toBe('waiting');
      expect(card.unansweredHostQuestionIds).toEqual(['q2']);
    });

    it('lists none outside the waiting state', async () => {
      entryRows[0] = { ...entryRows[0], status: 'unmatched' };
      const card = await service.card('picnic', 'me');
      expect(card.state).toBe('unmatched');
      expect(card.unansweredHostQuestionIds).toEqual([]);
    });

    it('merges the new answer over the saved ones and keeps the pairing', async () => {
      await service.updateHostAnswers('picnic', 'me', {
        hostAnswers: { q2: 'o1' },
      });
      expect(entries.update).toHaveBeenCalledTimes(1);
      expect(entries.update).toHaveBeenCalledWith(
        { id: 'entry-me', status: 'waiting' },
        { hostAnswers: { q1: 'o2', q2: 'o1' } },
      );
      expect(entries.save).not.toHaveBeenCalled();
    });

    it('refuses an option the question does not have', async () => {
      await expectRejection(
        service.updateHostAnswers('picnic', 'me', {
          hostAnswers: { q2: 'o9' },
        }),
        BadRequestException,
        { code: 'GO_TOGETHER_INVALID_ANSWERS' },
      );
      expect(entries.update).not.toHaveBeenCalled();
    });

    it('refuses answers that still leave a question open', async () => {
      await expectRejection(
        service.updateHostAnswers('picnic', 'me', { hostAnswers: {} }),
        BadRequestException,
        { code: 'GO_TOGETHER_INVALID_ANSWERS' },
      );
    });

    it('refuses a member who is not waiting', async () => {
      entryRows[0] = { ...entryRows[0], status: 'grouped' };
      await expectRejection(
        service.updateHostAnswers('picnic', 'me', {
          hostAnswers: { q2: 'o1' },
        }),
        ConflictException,
        { code: 'GO_TOGETHER_NOT_WAITING' },
      );
      expect(entries.update).not.toHaveBeenCalled();
    });

    it('refuses a member who can no longer join, as opt-in does', async () => {
      eligibility.memberBlockers.mockResolvedValue(
        new Map([['me', 'notGoing']]),
      );
      await expectRejection(
        service.updateHostAnswers('picnic', 'me', {
          hostAnswers: { q2: 'o1' },
        }),
        ForbiddenException,
        { code: 'GO_TOGETHER_INELIGIBLE', reason: 'notGoing' },
      );
      expect(entries.update).not.toHaveBeenCalled();
    });

    it('refuses once opt-in has closed', async () => {
      eligibility.eventBlocker.mockReturnValue('closed');
      await expectRejection(
        service.updateHostAnswers('picnic', 'me', {
          hostAnswers: { q2: 'o1' },
        }),
        ConflictException,
        { code: 'GO_TOGETHER_UNAVAILABLE', reason: 'closed' },
      );
    });
  });

  describe('a host save landing between the checks and the write', () => {
    const switchedOff = { ...config, enabled: false } as EventMatchConfig;
    const editedQuestion = {
      ...config,
      hostQuestions: [
        {
          id: 'q1',
          prompt: 'Coffee or tea?',
          options: [
            { id: 'o1', label: 'Espresso' },
            { id: 'o2', label: 'Tea' },
          ],
        },
      ],
    };
    const closedFields = {
      status: 'withdrawn',
      pairStatus: 'none',
      pairPartnerId: null,
      mergeOfferGroupId: null,
      lens: null,
      lensConsentedAt: null,
    };

    it('re-reads the config under a share lock after a solo opt-in', async () => {
      await service.optIn('picnic', 'me', {
        mode: 'solo',
        hostAnswers: { q1: 'o2' },
      });
      expect(lockedConfigs.findOne).toHaveBeenCalledWith({
        where: { eventId: 'event-1' },
        lock: { mode: 'pessimistic_read' },
      });
      expect(entries.update).not.toHaveBeenCalled();
    });

    it('withdraws a solo opt-in when the host switched Go together off meanwhile', async () => {
      lockedConfigs.findOne.mockResolvedValue(switchedOff);
      await service.optIn('picnic', 'me', {
        mode: 'solo',
        hostAnswers: { q1: 'o2' },
      });
      expect(entries.update).toHaveBeenCalledWith(
        { eventId: 'event-1', userId: 'me', status: 'waiting' },
        closedFields,
      );
    });

    it('sends no pair invite when the opt-in was withdrawn by a switch-off', async () => {
      lockedConfigs.findOne.mockResolvedValue(switchedOff);
      await service.optIn('picnic', 'me', {
        mode: 'pair',
        partnerSlug: 'friend-slug',
        hostAnswers: { q1: 'o2' },
      });
      expect(entries.update).toHaveBeenCalledWith(
        { eventId: 'event-1', userId: 'me', status: 'waiting' },
        closedFields,
      );
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('drops an answer to a question the host edited meanwhile', async () => {
      entryRows.push({
        id: 'entry-me',
        eventId: 'event-1',
        userId: 'me',
        status: 'withdrawn',
        pairStatus: 'none',
        pairPartnerId: null,
        hostAnswers: {},
        lens: null,
      });
      lockedConfigs.findOne.mockResolvedValue(editedQuestion);
      await service.optIn('picnic', 'me', {
        mode: 'solo',
        hostAnswers: { q1: 'o1' },
      });
      expect(entries.update).toHaveBeenCalledWith(
        { id: 'entry-me' },
        { hostAnswers: {} },
      );
    });

    it('refuses an acceptance when the host switched Go together off meanwhile', async () => {
      entryRows.push({
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: 'me',
        pairStatus: 'pending',
        status: 'waiting',
        lens: null,
      });
      lockedConfigs.findOne.mockResolvedValue(switchedOff);
      await expectRejection(
        service.acceptPair('picnic', 'me', { hostAnswers: { q1: 'o2' } }),
        ConflictException,
        { code: 'GO_TOGETHER_UNAVAILABLE', reason: 'notEnabled' },
      );
      expect(entries.update).not.toHaveBeenCalled();
      expect(entries.save).not.toHaveBeenCalled();
    });

    it('stores an acceptance without the answer to a question edited meanwhile', async () => {
      entryRows.push({
        id: 'entry-friend',
        eventId: 'event-1',
        userId: 'friend',
        pairPartnerId: 'me',
        pairStatus: 'pending',
        status: 'waiting',
        lens: null,
      });
      lockedConfigs.findOne.mockResolvedValue(editedQuestion);
      await service.acceptPair('picnic', 'me', { hostAnswers: { q1: 'o1' } });
      expect(entries.save).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'me',
          pairStatus: 'accepted',
          hostAnswers: {},
        }),
      );
    });

    it('withdraws a waiting member answering again after a switch-off', async () => {
      entryRows.push({
        id: 'entry-me',
        eventId: 'event-1',
        userId: 'me',
        status: 'waiting',
        pairStatus: 'none',
        pairPartnerId: null,
        hostAnswers: {},
        lens: null,
      });
      lockedConfigs.findOne.mockResolvedValue(switchedOff);
      await service.updateHostAnswers('picnic', 'me', {
        hostAnswers: { q1: 'o1' },
      });
      expect(entries.update).toHaveBeenCalledWith(
        { id: 'entry-me', status: 'waiting' },
        { hostAnswers: { q1: 'o1' } },
      );
      expect(entries.update).toHaveBeenLastCalledWith(
        { eventId: 'event-1', userId: 'me', status: 'waiting' },
        closedFields,
      );
    });
  });
});
