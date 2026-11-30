import { DataSource } from 'typeorm';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { SubprofileKind } from '../subprofiles/entities/subprofile.entity';
import {
  ADMIN_CINEMA_PERSONA_SEARCH_SQL,
  ADMIN_CINEMA_SUBMISSIONS_RECEIVED_COUNT_SQL,
  AdminCinemaConsoleService,
} from './admin-cinema-console.service';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import { linkableCinemaPersonaSql } from './cinema-visibility';

describe('AdminCinemaConsoleService', () => {
  let dataSource: { query: jest.Mock };
  let requests: { countWaiting: jest.Mock };
  let service: AdminCinemaConsoleService;

  beforeEach(() => {
    dataSource = { query: jest.fn() };
    requests = { countWaiting: jest.fn().mockResolvedValue(3) };
    service = new AdminCinemaConsoleService(
      dataSource as unknown as DataSource,
      requests as unknown as CinemaAccessRequestsService,
    );
  });

  describe('counts', () => {
    beforeEach(() => {
      dataSource.query.mockResolvedValue([{ total_count: 2 }]);
    });

    it('answers 0 access requests to an editorial-only caller without counting', async () => {
      await expect(
        service.counts({ userId: 'ed-1', role: 'member' } as CurrentUserData),
      ).resolves.toEqual({ submissionsReceived: 2, accessRequests: 0 });
      expect(requests.countWaiting).not.toHaveBeenCalled();
    });

    it('counts waiting requests for a moderator', async () => {
      await expect(
        service.counts({
          userId: 'mod-1',
          role: 'moderator',
        } as CurrentUserData),
      ).resolves.toEqual({ submissionsReceived: 2, accessRequests: 3 });
      expect(requests.countWaiting).toHaveBeenCalledTimes(1);
    });

    it('counts waiting requests for an admin', async () => {
      await expect(
        service.counts({ userId: 'adm-1', role: 'admin' } as CurrentUserData),
      ).resolves.toEqual({ submissionsReceived: 2, accessRequests: 3 });
    });

    it('counts only received submissions', async () => {
      await service.counts({
        userId: 'mod-1',
        role: 'moderator',
      } as CurrentUserData);
      expect(dataSource.query).toHaveBeenCalledWith(
        ADMIN_CINEMA_SUBMISSIONS_RECEIVED_COUNT_SQL,
      );
      expect(ADMIN_CINEMA_SUBMISSIONS_RECEIVED_COUNT_SQL).toContain(
        `"status" = 'received'`,
      );
    });

    it('reads 0 submissions when the count query returns no row', async () => {
      dataSource.query.mockResolvedValue([]);
      await expect(
        service.counts({ userId: 'ed-1', role: 'member' } as CurrentUserData),
      ).resolves.toEqual({ submissionsReceived: 0, accessRequests: 0 });
    });
  });

  describe('searchPersonas', () => {
    it('searches listenable personas of one kind, 20 at most, wildcards literal', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.searchPersonas({ q: '50%', kind: SubprofileKind.Curator });
      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining(linkableCinemaPersonaSql('persona')),
        ['%50\\%%', 'curator', 20],
      );
    });

    it('searches every kind when none is given', async () => {
      dataSource.query.mockResolvedValue([]);
      await service.searchPersonas({ q: 'rita' });
      expect(dataSource.query).toHaveBeenCalledWith(
        ADMIN_CINEMA_PERSONA_SEARCH_SQL,
        ['%rita%', null, 20],
      );
    });

    it('matches name or handle and orders by lowercase name then id', () => {
      expect(ADMIN_CINEMA_PERSONA_SEARCH_SQL).toContain(
        `"persona"."display_name" ILIKE $1 OR "persona"."handle" ILIKE $1`,
      );
      expect(ADMIN_CINEMA_PERSONA_SEARCH_SQL).toContain(
        `ORDER BY lower("persona"."display_name"), "persona"."id"`,
      );
      expect(ADMIN_CINEMA_PERSONA_SEARCH_SQL).toContain('LIMIT $3');
    });

    it('maps rows to persona refs', async () => {
      dataSource.query.mockResolvedValue([
        {
          id: 'p-1',
          handle: 'rita',
          display_name: 'Rita Lobo',
          kind: 'curator',
          avatar_url: null,
        },
      ]);
      await expect(service.searchPersonas({ q: 'rita' })).resolves.toEqual([
        {
          id: 'p-1',
          handle: 'rita',
          name: 'Rita Lobo',
          kind: 'curator',
          avatarUrl: null,
        },
      ]);
    });
  });
});
