import { NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { Listing, SafeSpaceStatus } from '../listings/entities/listing.entity';
import { ADULT_LISTING_CATEGORY_SLUG } from '../listings/listing-categories';
import { SafeSpaceVisitsService } from '../safe-space-vouches/safe-space-visits.service';
import { SafeSpaceBadgeSuspension } from './entities/safe-space-badge-suspension.entity';
import { SafeSpaceFlag } from './entities/safe-space-flag.entity';
import { SafeSpaceNomination } from './entities/safe-space-nomination.entity';
import { SafeSpaceAuditService } from './safe-space-audit.service';
import { SafeSpaceBadgeService } from './safe-space-badge.service';
import { SafeSpaceNotifierService } from './safe-space-notifier.service';

function makeListing(overrides: Partial<Listing> = {}): Listing {
  return {
    id: 'listing-1',
    slug: 'casa-aberta',
    safeSpaceStatus: SafeSpaceStatus.Verified,
    cats: [],
    ...overrides,
  } as Listing;
}

function build(listing: Listing | null, isTakenDown = false) {
  const listings = { findOne: jest.fn().mockResolvedValue(listing) };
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
  const service = new SafeSpaceBadgeService(
    listings as unknown as Repository<Listing>,
    {} as Repository<SafeSpaceFlag>,
    {} as Repository<SafeSpaceBadgeSuspension>,
    {} as Repository<SafeSpaceNomination>,
    {} as SafeSpaceVisitsService,
    {} as SafeSpaceAuditService,
    {} as SafeSpaceNotifierService,
    contentModeration as unknown as ContentModerationService,
  );
  return { service, listings, statesForAnyType };
}

describe('SafeSpaceBadgeService.resolvePublicSpaceBySlug', () => {
  it('resolves a space that is live, shown and not taken down', async () => {
    const { service } = build(makeListing());

    const resolved = await service.resolvePublicSpaceBySlug(' casa-aberta ');

    expect(resolved.slug).toBe('casa-aberta');
  });

  it('refuses a taken-down space with the same answer as a missing one', async () => {
    const takenDown = build(makeListing(), true);
    const missing = build(null);

    const takenDownError = await takenDown.service
      .resolvePublicSpaceBySlug('casa-aberta')
      .catch((error: unknown) => error);
    const missingError = await missing.service
      .resolvePublicSpaceBySlug('casa-aberta')
      .catch((error: unknown) => error);

    expect(takenDownError).toBeInstanceOf(NotFoundException);
    expect(missingError).toBeInstanceOf(NotFoundException);
    expect((takenDownError as NotFoundException).getStatus()).toBe(
      (missingError as NotFoundException).getStatus(),
    );
    expect((takenDownError as NotFoundException).getResponse()).toEqual(
      (missingError as NotFoundException).getResponse(),
    );
    expect(takenDown.statesForAnyType).toHaveBeenCalledWith(
      expect.arrayContaining(['business', 'listing']),
      ['casa-aberta'],
    );
  });

  it('resolves an 18+ space, as the safe-space detail page does', async () => {
    const { service } = build(
      makeListing({ cats: [ADULT_LISTING_CATEGORY_SLUG] }),
    );

    await expect(
      service.resolvePublicSpaceBySlug('casa-aberta'),
    ).resolves.toMatchObject({ slug: 'casa-aberta' });
  });

  it('refuses a taken-down 18+ space like a missing one', async () => {
    const { service } = build(
      makeListing({ cats: [ADULT_LISTING_CATEGORY_SLUG] }),
      true,
    );

    await expect(
      service.resolvePublicSpaceBySlug('casa-aberta'),
    ).rejects.toThrow(new NotFoundException('Safe space not found'));
  });
});
