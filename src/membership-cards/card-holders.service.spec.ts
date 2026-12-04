import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { Profile } from '../users/entities/profile.entity';
import { CardHoldersService } from './card-holders.service';
import { CardProgramsService } from './card-programs.service';
import { CardScanLogService } from './card-scan-log.service';
import { CardTokenService } from './card-token.service';
import { MembershipCardsService } from './membership-cards.service';

const SLUG = 'queer-devs';
const ACTOR_ID = 'actor-1';
const COMMUNITY_ID = 'community-1';

describe('CardHoldersService staff gates', () => {
  let service: CardHoldersService;
  let membership: {
    assertOwnerOrModBySlug: jest.Mock;
    assertStaffForReadBySlug: jest.Mock;
  };
  let programs: { programForCommunity: jest.Mock };
  let cards: { issueForRoster: jest.Mock };

  beforeEach(async () => {
    membership = {
      assertOwnerOrModBySlug: jest.fn().mockResolvedValue(COMMUNITY_ID),
      assertStaffForReadBySlug: jest.fn().mockResolvedValue(COMMUNITY_ID),
    };
    programs = { programForCommunity: jest.fn().mockResolvedValue(null) };
    cards = { issueForRoster: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CardHoldersService,
        { provide: CommunityMembershipService, useValue: membership },
        { provide: CardProgramsService, useValue: programs },
        { provide: MembershipCardsService, useValue: cards },
        { provide: CardTokenService, useValue: {} },
        { provide: CardScanLogService, useValue: {} },
        { provide: getRepositoryToken(Community), useValue: {} },
        { provide: getRepositoryToken(CommunityMember), useValue: {} },
        { provide: getRepositoryToken(Profile), useValue: {} },
      ],
    }).compile();
    service = module.get(CardHoldersService);
  });

  it('lists holders through the staff READ gate and never the write gate', async () => {
    await expect(service.listForCommunity(SLUG, ACTOR_ID)).resolves.toEqual([]);

    expect(membership.assertStaffForReadBySlug).toHaveBeenCalledWith(
      SLUG,
      ACTOR_ID,
    );
    expect(membership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
  });

  it('propagates the read gate refusal before any programme is read', async () => {
    const gateError = new NotFoundException('gate refused');
    membership.assertStaffForReadBySlug.mockRejectedValue(gateError);

    await expect(service.listForCommunity(SLUG, ACTOR_ID)).rejects.toBe(
      gateError,
    );
    expect(programs.programForCommunity).not.toHaveBeenCalled();
  });

  it('issues cards through the staff WRITE gate and propagates its refusal', async () => {
    const gateError = new Error('archived');
    membership.assertOwnerOrModBySlug.mockRejectedValue(gateError);

    await expect(service.issueForCommunity(SLUG, ACTOR_ID)).rejects.toBe(
      gateError,
    );
    expect(membership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
      SLUG,
      ACTOR_ID,
    );
    expect(membership.assertStaffForReadBySlug).not.toHaveBeenCalled();
    expect(cards.issueForRoster).not.toHaveBeenCalled();
  });
});
