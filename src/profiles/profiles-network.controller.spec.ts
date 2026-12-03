import { NotFoundException } from '@nestjs/common';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { ConnectionsService } from '../connections/connections.service';
import { EventsService } from '../events/events.service';
import { VouchService } from '../vouch/vouch.service';
import { LastActiveService } from './last-active.service';
import { NowInsightsService } from './now-insights.service';
import { MembersController, ProfilesController } from './profiles.controller';
import { ProfilesService } from './profiles.service';

// SEC-138: the named trust network (the voucher roster and the named mutual
// connections) follows the limited-card rule the events section already
// follows. The counts the limited card carries stay.
const viewer: CurrentUserData = {
  userId: 'viewer-1',
  email: 'viewer@example.test',
  status: 'active',
  role: 'member',
};

describe('ProfilesController.getMutuals', () => {
  const namedMutuals = {
    count: 3,
    members: [
      { slug: 'ana', firstName: 'Ana', lastName: 'Lima', avatarUrl: null },
    ],
  };
  let target: { userId: string; slug: string; privateNetwork: boolean };
  let controller: ProfilesController;
  let profilesService: {
    findBySlugOrThrow: jest.Mock;
    canViewFull: jest.Mock;
    visibleMemberIds: jest.Mock;
  };
  let connectionsService: { mutualMembers: jest.Mock };

  // Built directly, as in profiles-events.controller.spec.ts: a testing
  // module would also have to resolve every guard the other routes declare.
  beforeEach(() => {
    target = { userId: 'member-1', slug: 'sam', privateNetwork: false };
    profilesService = {
      findBySlugOrThrow: jest.fn().mockImplementation(() => target),
      canViewFull: jest.fn().mockResolvedValue(true),
      visibleMemberIds: jest.fn().mockResolvedValue(new Set(['ana'])),
    };
    connectionsService = {
      mutualMembers: jest.fn().mockResolvedValue(namedMutuals),
    };
    controller = new ProfilesController(
      profilesService as unknown as ProfilesService,
      connectionsService as unknown as ConnectionsService,
      {} as LastActiveService,
      {} as NowInsightsService,
      {} as EventsService,
    );
  });

  it('lets the profile gate 404 through untouched', async () => {
    const notFound = new NotFoundException('Profile not found');
    profilesService.findBySlugOrThrow.mockRejectedValue(notFound);

    await expect(controller.getMutuals(viewer, 'gone')).rejects.toBe(notFound);
    expect(profilesService.canViewFull).not.toHaveBeenCalled();
    expect(connectionsService.mutualMembers).not.toHaveBeenCalled();
  });

  it('answers a zero count and no names to a viewer held to the limited card', async () => {
    profilesService.canViewFull.mockResolvedValue(false);

    const response = await controller.getMutuals(viewer, 'sam');

    expect(response).toEqual({ count: 0, members: [] });
    expect(profilesService.canViewFull).toHaveBeenCalledWith(
      target,
      'viewer-1',
    );
    expect(connectionsService.mutualMembers).not.toHaveBeenCalled();
  });

  it('keeps the count and reads no names when the member keeps their trust network private', async () => {
    target.privateNetwork = true;
    connectionsService.mutualMembers.mockResolvedValue({
      count: 3,
      members: [],
    });

    const response = await controller.getMutuals(viewer, 'sam');

    expect(connectionsService.mutualMembers).toHaveBeenCalledWith(
      'viewer-1',
      'member-1',
      expect.any(Function),
      0,
    );
    expect(response).toEqual({ count: 3, members: [] });
  });

  it('names the mutuals for a viewer who sees the full profile', async () => {
    const response = await controller.getMutuals(viewer, 'sam');

    expect(connectionsService.mutualMembers).toHaveBeenCalledWith(
      'viewer-1',
      'member-1',
      expect.any(Function),
    );
    expect(response).toEqual(namedMutuals);
  });

  // SEC-161: the resolver handed to `mutualMembers` is the directory boundary
  // bound to the caller, so every mutual is checked against what this viewer
  // may see.
  it('binds the member visibility boundary to the caller', async () => {
    await controller.getMutuals(viewer, 'sam');

    const [, , visibleMemberIds] = connectionsService.mutualMembers.mock
      .calls[0] as [
      string,
      string,
      (userIds: string[]) => Promise<Set<string>>,
    ];
    const visibleIds = await visibleMemberIds(['ana', 'bea']);

    expect(profilesService.visibleMemberIds).toHaveBeenCalledWith('viewer-1', [
      'ana',
      'bea',
    ]);
    expect(visibleIds).toEqual(new Set(['ana']));
  });

  it('short-circuits on the viewer own profile', async () => {
    target.userId = 'viewer-1';

    const response = await controller.getMutuals(viewer, 'sam');

    expect(response).toEqual({ count: 0, members: [] });
    expect(connectionsService.mutualMembers).not.toHaveBeenCalled();
  });
});

describe('MembersController.vouchers', () => {
  const target = { userId: 'member-1', slug: 'sam' };
  const roster = {
    count: 2,
    vouchers: [{ slug: 'ana', firstName: 'Ana', lastName: 'Lima' }],
  };
  let controller: MembersController;
  let profilesService: {
    findBySlugOrThrow: jest.Mock;
    canViewFull: jest.Mock;
    visibleMemberIds: jest.Mock;
  };
  let vouchService: { listVouchers: jest.Mock; getVouchCount: jest.Mock };

  beforeEach(() => {
    profilesService = {
      findBySlugOrThrow: jest.fn().mockResolvedValue(target),
      canViewFull: jest.fn().mockResolvedValue(true),
      visibleMemberIds: jest.fn(),
    };
    vouchService = {
      listVouchers: jest.fn().mockResolvedValue(roster),
      getVouchCount: jest.fn().mockResolvedValue(2),
    };
    controller = new MembersController(
      profilesService as unknown as ProfilesService,
      vouchService as unknown as VouchService,
    );
  });

  it('lets the profile gate 404 through untouched', async () => {
    const notFound = new NotFoundException('Profile not found');
    profilesService.findBySlugOrThrow.mockRejectedValue(notFound);

    await expect(controller.vouchers(viewer, 'gone', {})).rejects.toBe(
      notFound,
    );
    expect(profilesService.canViewFull).not.toHaveBeenCalled();
    expect(vouchService.listVouchers).not.toHaveBeenCalled();
  });

  it('answers the true count and an empty roster to a viewer held to the limited card', async () => {
    profilesService.canViewFull.mockResolvedValue(false);

    const response = await controller.vouchers(viewer, 'sam', {});

    expect(response).toEqual({ count: 2, vouchers: [] });
    expect(profilesService.canViewFull).toHaveBeenCalledWith(
      target,
      'viewer-1',
    );
    expect(vouchService.getVouchCount).toHaveBeenCalledWith('member-1');
    expect(vouchService.listVouchers).not.toHaveBeenCalled();
  });

  it('reads the roster for a viewer who sees the full profile', async () => {
    const response = await controller.vouchers(viewer, 'sam', {});

    expect(vouchService.listVouchers).toHaveBeenCalledTimes(1);
    expect(vouchService.listVouchers).toHaveBeenCalledWith(
      target,
      'viewer-1',
      expect.any(Function),
      {},
    );
    expect(response).toEqual(roster);
  });
});
