import type { Repository, SelectQueryBuilder } from 'typeorm';
import type { Profile } from '../users/entities/profile.entity';
import {
  MEMBER_TAKEDOWN_SUBJECT_TYPE,
  MemberVisibilityGateServices,
  applyMemberVisibilityGates,
  excludeTakenDownMembers,
  findVisibleMemberIds,
} from './member-visibility-boundary';
import { MEMBER_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';

type QueryBuilderStub = Record<string, jest.Mock> & { andWhere: jest.Mock };

function queryBuilderStub(visibleRows: { user_id: string }[] = []) {
  const queryBuilder = { andWhere: jest.fn() } as QueryBuilderStub;
  for (const method of ['innerJoin', 'select', 'where', 'andWhere']) {
    queryBuilder[method] = jest.fn().mockReturnValue(queryBuilder);
  }
  queryBuilder.getRawMany = jest.fn().mockResolvedValue(visibleRows);
  return queryBuilder;
}

function asQueryBuilder(
  queryBuilder: QueryBuilderStub,
): SelectQueryBuilder<Profile> {
  return queryBuilder as unknown as SelectQueryBuilder<Profile>;
}

function gateServicesStub() {
  return {
    blockFilter: { excludeBlocked: jest.fn() },
    hiddenFrom: { excludeHiddenFrom: jest.fn() },
  };
}

function andWherePredicates(queryBuilder: QueryBuilderStub): string[] {
  return queryBuilder.andWhere.mock.calls.map((call: unknown[]) =>
    String(call[0]),
  );
}

describe('member visibility boundary (ENG-756)', () => {
  describe('applyMemberVisibilityGates', () => {
    it('applies block, hidden-from and the 24 hour hide on the given alias', () => {
      const queryBuilder = queryBuilderStub();
      const gateServices = gateServicesStub();

      applyMemberVisibilityGates(
        asQueryBuilder(queryBuilder),
        'viewer-1',
        gateServices as unknown as MemberVisibilityGateServices,
        'profile',
      );

      expect(gateServices.blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"profile"."user_id"',
      );
      expect(gateServices.hiddenFrom.excludeHiddenFrom).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"profile"."user_id"',
      );
      expect(andWherePredicates(queryBuilder)).toEqual([
        '("profile"."hidden_until" IS NULL OR "profile"."hidden_until" <= now())',
      ]);
    });

    it('defaults the alias to p', () => {
      const queryBuilder = queryBuilderStub();
      const gateServices = gateServicesStub();

      applyMemberVisibilityGates(
        asQueryBuilder(queryBuilder),
        'viewer-1',
        gateServices as unknown as MemberVisibilityGateServices,
      );

      expect(gateServices.blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"p"."user_id"',
      );
    });
  });

  describe('excludeTakenDownMembers', () => {
    it('withholds a hidden or removed member subject keyed by slug or user id', () => {
      const queryBuilder = queryBuilderStub();

      excludeTakenDownMembers(asQueryBuilder(queryBuilder), 'p');

      const [predicate, parameters] = queryBuilder.andWhere.mock.calls[0] as [
        string,
        Record<string, string>,
      ];
      expect(predicate).toContain('"content_moderation" "member_takedown"');
      expect(predicate).toContain('IN ("p"."slug", "p"."user_id"::text)');
      expect(predicate).toContain('"member_takedown"."hidden_at" IS NOT NULL');
      expect(predicate).toContain('"member_takedown"."removed_at" IS NOT NULL');
      expect(parameters).toEqual({
        memberTakedownSubjectType: MEMBER_TAKEDOWN_SUBJECT_TYPE,
      });
      expect(MEMBER_TAKEDOWN_SUBJECT_TYPE).toBe('member');
    });

    it('splices the member moderation subject SQL verbatim', () => {
      const queryBuilder = queryBuilderStub();

      excludeTakenDownMembers(asQueryBuilder(queryBuilder), 'author_profile');

      const expected = MEMBER_MODERATION_SUBJECT.whereNotTakenDown(
        'author_profile',
        {
          parameterName: 'memberTakedownSubjectType',
          innerAlias: 'member_takedown',
        },
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        expected.sql,
        expected.parameters,
      );
      expect(expected.sql).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "member_takedown" WHERE "member_takedown"."subject_type" = :memberTakedownSubjectType AND "member_takedown"."subject_id" IN ("author_profile"."slug", "author_profile"."user_id"::text) AND ("member_takedown"."hidden_at" IS NOT NULL OR "member_takedown"."removed_at" IS NOT NULL))',
      );
    });
  });

  describe('findVisibleMemberIds', () => {
    it('reads nothing for an empty batch', async () => {
      const profiles = { createQueryBuilder: jest.fn() };

      const visibleIds = await findVisibleMemberIds(
        profiles as unknown as Repository<Profile>,
        gateServicesStub(),
        'viewer-1',
        [],
      );

      expect(visibleIds).toEqual(new Set());
      expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('answers the de-duplicated batch in one query with all four gates', async () => {
      const queryBuilder = queryBuilderStub([{ user_id: 'member-2' }]);
      const profiles = {
        createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
      };
      const gateServices = gateServicesStub();

      const visibleIds = await findVisibleMemberIds(
        profiles as unknown as Repository<Profile>,
        gateServices,
        'viewer-1',
        ['member-1', 'member-2', 'member-1'],
      );

      expect(visibleIds).toEqual(new Set(['member-2']));
      expect(profiles.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(profiles.createQueryBuilder).toHaveBeenCalledWith('p');
      expect(queryBuilder.innerJoin).toHaveBeenCalledWith(
        'p.user',
        'u',
        'u.status = :active',
        { active: 'active' },
      );
      expect(queryBuilder.where).toHaveBeenCalledWith(
        'p.user_id IN (:...visibleCandidateIds)',
        { visibleCandidateIds: ['member-1', 'member-2'] },
      );
      expect(gateServices.blockFilter.excludeBlocked).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"p"."user_id"',
      );
      expect(gateServices.hiddenFrom.excludeHiddenFrom).toHaveBeenCalledWith(
        queryBuilder,
        'viewer-1',
        '"p"."user_id"',
      );
      const predicates = andWherePredicates(queryBuilder);
      expect(
        predicates.some((predicate) => predicate.includes('hidden_until')),
      ).toBe(true);
      expect(
        predicates.some((predicate) => predicate.includes('member_takedown')),
      ).toBe(true);
    });
  });
});
