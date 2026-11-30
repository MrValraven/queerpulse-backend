import { ParseUUIDPipe } from '@nestjs/common';
import {
  GUARDS_METADATA,
  HTTP_CODE_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { Repository } from 'typeorm';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { FEATURE_KEY } from '../common/feature.decorator';
import { UserRole } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { AdminCinemaAccessController } from './admin-cinema-access.controller';
import { AdminCinemaAccessRequestsController } from './admin-cinema-access-requests.controller';
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaAccessRequestsController } from './cinema-access-requests.controller';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import { CinemaAccessService } from './cinema-access.service';
import { CinemaMeController } from './cinema-me.controller';

const guardsOf = (controller: object): unknown[] =>
  (Reflect.getMetadata(GUARDS_METADATA, controller) as unknown[]) ?? [];

const handlerOf = (
  controller: { prototype: unknown },
  methodName: string,
): object =>
  (controller.prototype as Record<string, object>)[methodName] as object;

const routePathOf = (
  controller: { prototype: unknown },
  methodName: string,
): unknown =>
  Reflect.getMetadata(PATH_METADATA, handlerOf(controller, methodName));

const allControllers = [
  CinemaMeController,
  CinemaAccessRequestsController,
  AdminCinemaAccessController,
  AdminCinemaAccessRequestsController,
];

describe('Cinema access controllers', () => {
  it.each(allControllers.map((controller) => [controller.name, controller]))(
    'tags %s with the cinema feature',
    (_name, controller) => {
      expect(Reflect.getMetadata(FEATURE_KEY, controller)).toBe('cinema');
    },
  );

  it('binds no CinemaAccessGuard on /cinema/me and /cinema/access-requests', () => {
    for (const controller of [
      CinemaMeController,
      CinemaAccessRequestsController,
    ]) {
      expect(guardsOf(controller)).toEqual([ActiveMemberGuard]);
      expect(guardsOf(controller)).not.toContain(CinemaAccessGuard);
    }
  });

  it.each(
    [AdminCinemaAccessController, AdminCinemaAccessRequestsController].map(
      (controller) => [controller.name, controller],
    ),
  )(
    'opens the drawer and Waiting routes of %s to Moderator and Admin',
    (_name, controller) => {
      expect(guardsOf(controller)).toEqual([ActiveMemberGuard, RolesGuard]);
      expect(Reflect.getMetadata(ROLES_KEY, controller)).toEqual([
        UserRole.Moderator,
        UserRole.Admin,
      ]);
    },
  );

  it('mounts the contract paths', () => {
    expect(Reflect.getMetadata(PATH_METADATA, CinemaMeController)).toBe(
      'cinema',
    );
    expect(routePathOf(CinemaMeController, 'me')).toBe('me');
    expect(
      Reflect.getMetadata(PATH_METADATA, CinemaAccessRequestsController),
    ).toBe('cinema/access-requests');
    expect(routePathOf(CinemaAccessRequestsController, 'cancelRequest')).toBe(
      'me',
    );
    expect(
      Reflect.getMetadata(PATH_METADATA, AdminCinemaAccessController),
    ).toBe('admin/members');
    expect(
      ['getAccess', 'grantAccess', 'revokeAccess'].map((handler) =>
        routePathOf(AdminCinemaAccessController, handler),
      ),
    ).toEqual([':id/cinema-access', ':id/cinema-access', ':id/cinema-access']);
    expect(
      Reflect.getMetadata(PATH_METADATA, AdminCinemaAccessRequestsController),
    ).toBe('admin/cinema/access-requests');
    expect(
      ['listWaiting', 'grantRequest', 'dismissRequest'].map((handler) =>
        routePathOf(AdminCinemaAccessRequestsController, handler),
      ),
    ).toEqual(['/', ':requestId/grant', ':requestId']);
  });

  it('answers 200 for the grant routes and 204 for the deletes', () => {
    expect(
      Reflect.getMetadata(
        HTTP_CODE_METADATA,
        handlerOf(AdminCinemaAccessController, 'grantAccess'),
      ),
    ).toBe(200);
    expect(
      Reflect.getMetadata(
        HTTP_CODE_METADATA,
        handlerOf(AdminCinemaAccessRequestsController, 'grantRequest'),
      ),
    ).toBe(200);
    for (const [controller, handler] of [
      [AdminCinemaAccessController, 'revokeAccess'],
      [AdminCinemaAccessRequestsController, 'dismissRequest'],
      [CinemaAccessRequestsController, 'cancelRequest'],
    ] as const) {
      expect(
        Reflect.getMetadata(HTTP_CODE_METADATA, handlerOf(controller, handler)),
      ).toBe(204);
    }
  });

  it('parses the drawer member id as a uuid', () => {
    for (const handler of ['getAccess', 'grantAccess', 'revokeAccess']) {
      const routeArgs = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        AdminCinemaAccessController,
        handler,
      ) as Record<string, { pipes?: unknown[] }>;
      const hasUuidPipe = Object.values(routeArgs).some((argument) =>
        (argument.pipes ?? []).includes(ParseUUIDPipe),
      );
      expect(hasUuidPipe).toBe(true);
    }
  });
});

describe('CinemaMeController', () => {
  let access: { hasAccess: jest.Mock };
  let requests: { hasPendingRequest: jest.Mock };
  let staffRoles: { exists: jest.Mock };
  let controller: CinemaMeController;

  beforeEach(() => {
    access = { hasAccess: jest.fn().mockResolvedValue(false) };
    requests = { hasPendingRequest: jest.fn().mockResolvedValue(false) };
    staffRoles = { exists: jest.fn().mockResolvedValue(false) };
    controller = new CinemaMeController(
      access as unknown as CinemaAccessService,
      requests as unknown as CinemaAccessRequestsService,
      staffRoles as unknown as Repository<UserStaffRole>,
    );
  });

  it('canManage is true for an editorial grant holder without a Cinema grant', async () => {
    access.hasAccess.mockResolvedValue(false);
    requests.hasPendingRequest.mockResolvedValue(true);
    staffRoles.exists.mockResolvedValue(true);
    await expect(
      controller.me({ userId: 'u', role: 'member' } as CurrentUserData),
    ).resolves.toEqual({
      hasAccess: false,
      hasPendingRequest: true,
      canManage: true,
    });
  });

  it('canManage is true for a moderator with no query', async () => {
    await expect(
      controller.me({ userId: 'u', role: 'moderator' } as CurrentUserData),
    ).resolves.toEqual({
      hasAccess: false,
      hasPendingRequest: false,
      canManage: true,
    });
    expect(staffRoles.exists).not.toHaveBeenCalled();
  });

  it('hasPendingRequest reads false whenever hasAccess, without reading the queue', async () => {
    access.hasAccess.mockResolvedValue(true);
    requests.hasPendingRequest.mockResolvedValue(true);
    await expect(
      controller.me({ userId: 'u', role: 'member' } as CurrentUserData),
    ).resolves.toEqual({
      hasAccess: true,
      hasPendingRequest: false,
      canManage: false,
    });
    expect(requests.hasPendingRequest).not.toHaveBeenCalled();
  });
});
