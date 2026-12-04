import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  Listing,
  ListingStatus,
  SafeSpaceStatus,
} from '../listings/entities/listing.entity';
import { ADULT_LISTING_CATEGORY_SLUG } from '../listings/listing-categories';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { SafeSpaceNomination } from '../safe-space-nominations/entities/safe-space-nomination.entity';
import { SafeSpaceMemberVouch } from './entities/safe-space-vouch.entity';
import { SafeSpaceVouchesService } from './safe-space-vouches.service';

/**
 * The load-bearing behaviour SP4 adds: `createVouch` — which used to notify NO
 * ONE — now tells the space's listing OWNER, and never the voucher themself.
 */
function makeListing(overrides: Partial<Listing> = {}): Listing {
  return {
    id: 'listing-1',
    ownerId: 'owner-1',
    name: 'Casa Aberta',
    slug: 'casa-aberta',
    status: ListingStatus.Live,
    safeSpaceStatus: SafeSpaceStatus.Verified,
    ...overrides,
  } as Listing;
}

function build(listing: Listing | null, isTakenDown = false) {
  const memberVouches = {
    findOne: jest.fn().mockResolvedValue(null),
    insert: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue(undefined),
    count: jest.fn().mockResolvedValue(1),
  };
  const listings = {
    findOne: jest.fn().mockResolvedValue(listing),
  };
  const notifications = {
    create: jest.fn().mockResolvedValue(null),
  };
  // No open nomination by default: these cases all describe an ALREADY
  // verified space, which short-circuits before the nomination lookup.
  const nominations = {
    count: jest.fn().mockResolvedValue(0),
  };
  const statesForAnyType = jest.fn(
    (_subjectTypes: readonly string[], subjectIds: readonly string[]) =>
      Promise.resolve(
        new Map(
          subjectIds.map((subjectId) => [
            subjectId,
            { hidden: isTakenDown, removed: false },
          ]),
        ),
      ),
  );
  const contentModeration = { statesForAnyType, stateFor: jest.fn() };
  const service = new SafeSpaceVouchesService(
    memberVouches as unknown as Repository<SafeSpaceMemberVouch>,
    listings as unknown as Repository<Listing>,
    notifications as unknown as NotificationsService,
    nominations as unknown as Repository<SafeSpaceNomination>,
    contentModeration as unknown as ContentModerationService,
  );
  return { service, memberVouches, listings, notifications, nominations };
}

describe('SafeSpaceVouchesService space resolution', () => {
  it('refuses a vouch on a taken-down space like a missing one, and records nothing', async () => {
    const takenDown = build(makeListing(), true);
    const missing = build(null);

    const takenDownError = await takenDown.service
      .createVouch('voucher-1', 'casa-aberta')
      .catch((error: unknown) => error);
    const missingError = await missing.service
      .createVouch('voucher-1', 'casa-aberta')
      .catch((error: unknown) => error);

    expect(takenDownError).toBeInstanceOf(NotFoundException);
    expect(missingError).toBeInstanceOf(NotFoundException);
    expect((takenDownError as NotFoundException).getResponse()).toEqual(
      (missingError as NotFoundException).getResponse(),
    );
    expect(takenDown.memberVouches.insert).not.toHaveBeenCalled();
    expect(takenDown.notifications.create).not.toHaveBeenCalled();
  });

  it('refuses withdrawing a vouch on a taken-down space like a missing one', async () => {
    const { service, memberVouches } = build(makeListing(), true);

    await expect(
      service.withdrawVouch('voucher-1', 'casa-aberta'),
    ).rejects.toThrow(new NotFoundException('Safe space not found'));
    expect(memberVouches.update).not.toHaveBeenCalled();
  });

  it('accepts a vouch on an 18+ space, as the safe-space detail page opens it', async () => {
    const { service, memberVouches } = build(
      makeListing({ cats: [ADULT_LISTING_CATEGORY_SLUG] }),
    );

    await expect(
      service.createVouch('voucher-1', 'casa-aberta'),
    ).resolves.toEqual({ vouchCount: 1 });
    expect(memberVouches.insert).toHaveBeenCalledTimes(1);
  });
});

describe('SafeSpaceVouchesService.createVouch', () => {
  it('notifies the space OWNER with a SafeSpaceVouch, and never the voucher', async () => {
    const { service, notifications } = build(makeListing());

    await service.createVouch('voucher-1', 'casa-aberta');

    expect(notifications.create).toHaveBeenCalledTimes(1);
    const [recipientId, type, payload, actorId] = notifications.create.mock
      .calls[0] as [string, NotificationType, Record<string, unknown>, string];
    // The OWNER is the recipient — not the voucher.
    expect(recipientId).toBe('owner-1');
    expect(recipientId).not.toBe('voucher-1');
    expect(type).toBe(NotificationType.SafeSpaceVouch);
    // The voucher is the actor (so a blocked/muted voucher is filtered) and is
    // named in the payload for a non-anonymous vouch.
    expect(actorId).toBe('voucher-1');
    expect(payload).toEqual({
      spaceId: 'listing-1',
      spaceName: 'Casa Aberta',
      spaceSlug: 'casa-aberta',
      voucherId: 'voucher-1',
    });
  });

  it('omits voucherId from the payload for an anonymous vouch (but keeps it as the actorId)', async () => {
    const { service, notifications } = build(makeListing());

    await service.createVouch('voucher-1', 'casa-aberta', { anonymous: true });

    const [, , payload, actorId] = notifications.create.mock.calls[0] as [
      string,
      NotificationType,
      Record<string, unknown>,
      string,
    ];
    expect(payload).not.toHaveProperty('voucherId');
    // Block/mute gate is still fed the voucher's id even when anonymous.
    expect(actorId).toBe('voucher-1');
  });

  it('rejects an owner vouching for their own space (L8) and records nothing', async () => {
    const { service, memberVouches, notifications } = build(
      makeListing({ ownerId: 'self-1' }),
    );

    // A space's own owner must not be able to +1 their own public vouchCount:
    // the guard throws before any row is written or any notification fires.
    await expect(service.createVouch('self-1', 'casa-aberta')).rejects.toThrow(
      BadRequestException,
    );
    expect(memberVouches.insert).not.toHaveBeenCalled();
    expect(memberVouches.update).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });
});
