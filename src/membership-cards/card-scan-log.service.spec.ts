import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { CardProgramsService } from './card-programs.service';
import { CardScanLogService } from './card-scan-log.service';
import { MembershipCardScan } from './entities/membership-card-scan.entity';

const SLUG = 'queer-devs';
const ACTOR_ID = 'actor-1';

describe('CardScanLogService staff read gate', () => {
  let service: CardScanLogService;
  let membership: {
    assertOwnerOrModBySlug: jest.Mock;
    assertStaffForReadBySlug: jest.Mock;
  };
  let programs: { programForCommunity: jest.Mock };

  beforeEach(async () => {
    membership = {
      assertOwnerOrModBySlug: jest.fn(),
      assertStaffForReadBySlug: jest.fn().mockResolvedValue('community-1'),
    };
    programs = { programForCommunity: jest.fn().mockResolvedValue(null) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CardScanLogService,
        { provide: CommunityMembershipService, useValue: membership },
        { provide: CardProgramsService, useValue: programs },
        { provide: getRepositoryToken(MembershipCardScan), useValue: {} },
      ],
    }).compile();
    service = module.get(CardScanLogService);
  });

  it('reads the counts through the staff READ gate and never the write gate', async () => {
    await expect(
      service.countsForCommunity(SLUG, ACTOR_ID),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(membership.assertStaffForReadBySlug).toHaveBeenCalledWith(
      SLUG,
      ACTOR_ID,
    );
    expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
  });

  it('propagates the read gate refusal before any programme is read', async () => {
    const gateError = new NotFoundException('gate refused');
    membership.assertStaffForReadBySlug.mockRejectedValue(gateError);

    await expect(service.countsForCommunity(SLUG, ACTOR_ID)).rejects.toBe(
      gateError,
    );
    expect(programs.programForCommunity).not.toHaveBeenCalled();
  });
});
