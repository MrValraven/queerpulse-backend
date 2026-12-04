import type {
  ContentModerationService,
  ContentModerationState,
} from './content-moderation.service';
import {
  isTakenDownState,
  LISTING_MODERATION_SUBJECT,
  MEMBER_MODERATION_SUBJECT,
  PERSONA_MODERATION_SUBJECT,
  POST_MODERATION_SUBJECT,
} from './moderation-subject';

/**
 * The takedown check per moderation subject, in both forms: the exact SQL
 * text each subject renders, and the reads the row form makes against the
 * moderation service. The parity of the two forms on real Postgres lives in
 * `src/database/moderation-subject-parity.postgres.spec.ts`.
 */

type ModerationReads = Pick<
  ContentModerationService,
  'stateFor' | 'statesFor' | 'statesForAnyType'
>;

const VISIBLE_STATE: ContentModerationState = { hidden: false, removed: false };
const HIDDEN_STATE: ContentModerationState = { hidden: true, removed: false };
const REMOVED_STATE: ContentModerationState = { hidden: true, removed: true };
const REMOVED_ONLY_STATE: ContentModerationState = {
  hidden: false,
  removed: true,
};

const CLEAR_PERSONA = { id: 'a1000000-0000-4000-8000-000000000001' };
const HIDDEN_PERSONA = { id: 'a1000000-0000-4000-8000-000000000002' };
const REMOVED_PERSONA = { id: 'a1000000-0000-4000-8000-000000000003' };

const CLEAR_LISTING = { slug: 'tasca-do-philippine' };
const HIDDEN_LISTING = { slug: 'bar-do-rio' };

const CLEAR_MEMBER = {
  slug: 'tiago-lisbon',
  userId: 'a2000000-0000-4000-8000-000000000001',
};
const MEMBER_HIDDEN_BY_SLUG = {
  slug: 'philippine-harbour',
  userId: 'a2000000-0000-4000-8000-000000000002',
};
const MEMBER_REMOVED_BY_USER_ID = {
  slug: 'marta-porto',
  userId: 'a2000000-0000-4000-8000-000000000003',
};

const CLEAR_POST = { id: 'a3000000-0000-4000-8000-000000000001' };
const HIDDEN_POST = { id: 'a3000000-0000-4000-8000-000000000002' };

/**
 * Moderation reads answering from one map of states keyed by subject id, the
 * way the real service does: `stateFor` falls back to visible, the page
 * reads leave a subject with no state out of the map.
 */
function moderationAnswering(
  states: ReadonlyMap<string, ContentModerationState>,
): {
  reads: jest.Mocked<ModerationReads>;
  moderation: ContentModerationService;
} {
  const reads: jest.Mocked<ModerationReads> = {
    stateFor: jest.fn(),
    statesFor: jest.fn(),
    statesForAnyType: jest.fn(),
  };
  const pageOf = (
    subjectIds: readonly string[],
  ): Map<string, ContentModerationState> => {
    const page = new Map<string, ContentModerationState>();
    for (const subjectId of subjectIds) {
      const state = states.get(subjectId);
      if (state) page.set(subjectId, state);
    }
    return page;
  };
  reads.stateFor.mockImplementation((_subjectType, subjectId) =>
    Promise.resolve(states.get(subjectId) ?? VISIBLE_STATE),
  );
  reads.statesFor.mockImplementation((_subjectType, subjectIds) =>
    Promise.resolve(pageOf(subjectIds)),
  );
  reads.statesForAnyType.mockImplementation((_subjectTypes, subjectIds) =>
    Promise.resolve(pageOf(subjectIds)),
  );
  return { reads, moderation: reads as unknown as ContentModerationService };
}

describe('moderation subject SQL', () => {
  describe('persona', () => {
    it('renders the withheld NOT EXISTS over an alias row with the given inner alias', () => {
      expect(
        PERSONA_MODERATION_SUBJECT.notTakenDownSql('persona', {
          innerAlias: 'studio_persona_moderation',
        }),
      ).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "studio_persona_moderation" WHERE "studio_persona_moderation"."subject_type" = \'subprofile\' AND "studio_persona_moderation"."subject_id" = "persona"."id"::text AND ("studio_persona_moderation"."hidden_at" IS NOT NULL OR "studio_persona_moderation"."removed_at" IS NOT NULL))',
      );
    });

    it('defaults the inner alias to <alias>_moderation', () => {
      expect(PERSONA_MODERATION_SUBJECT.notTakenDownSql('persona')).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "persona_moderation" WHERE "persona_moderation"."subject_type" = \'subprofile\' AND "persona_moderation"."subject_id" = "persona"."id"::text AND ("persona_moderation"."hidden_at" IS NOT NULL OR "persona_moderation"."removed_at" IS NOT NULL))',
      );
    });

    it('renders the takedown test as the same body under EXISTS', () => {
      const takenDown = PERSONA_MODERATION_SUBJECT.takenDownSql('persona');
      expect(takenDown).toBe(
        'EXISTS (SELECT 1 FROM "content_moderation" "persona_moderation" WHERE "persona_moderation"."subject_type" = \'subprofile\' AND "persona_moderation"."subject_id" = "persona"."id"::text AND ("persona_moderation"."hidden_at" IS NOT NULL OR "persona_moderation"."removed_at" IS NOT NULL))',
      );
      expect(takenDown.startsWith('EXISTS (')).toBe(true);
      expect(`NOT ${takenDown}`).toBe(
        PERSONA_MODERATION_SUBJECT.notTakenDownSql('persona'),
      );
    });

    it('renders the same text for an explicit withheld rule and for no rule', () => {
      expect(
        PERSONA_MODERATION_SUBJECT.notTakenDownSql('persona', {
          rule: 'withheld',
        }),
      ).toBe(PERSONA_MODERATION_SUBJECT.notTakenDownSql('persona'));
    });

    it('binds the subject type as one parameter in whereNotTakenDown', () => {
      expect(
        PERSONA_MODERATION_SUBJECT.whereNotTakenDown('persona', {
          parameterName: 'subprofileSubjectType',
        }),
      ).toEqual({
        sql: 'NOT EXISTS (SELECT 1 FROM "content_moderation" "persona_moderation" WHERE "persona_moderation"."subject_type" = :subprofileSubjectType AND "persona_moderation"."subject_id" = "persona"."id"::text AND ("persona_moderation"."hidden_at" IS NOT NULL OR "persona_moderation"."removed_at" IS NOT NULL))',
        parameters: { subprofileSubjectType: 'subprofile' },
      });
    });

    it('renders an expression row as CAST(<expression> AS text) for the uuid key', () => {
      const expressionFor = jest.fn((column: string) => `Subprofile.${column}`);
      expect(
        PERSONA_MODERATION_SUBJECT.notTakenDownSql(expressionFor, {
          innerAlias: 'cm',
        }),
      ).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "cm" WHERE "cm"."subject_type" = \'subprofile\' AND "cm"."subject_id" = CAST(Subprofile.id AS text) AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL))',
      );
      expect(expressionFor).toHaveBeenCalledWith('id');
    });

    it('refuses an expression row without an explicit inner alias', () => {
      const expressionFor = (column: string): string => `Subprofile.${column}`;
      expect(() =>
        PERSONA_MODERATION_SUBJECT.notTakenDownSql(expressionFor),
      ).toThrow(
        'Moderation subject SQL refused: an expression row needs an explicit innerAlias',
      );
      expect(() =>
        PERSONA_MODERATION_SUBJECT.takenDownSql(expressionFor),
      ).toThrow('an expression row needs an explicit innerAlias');
      expect(() =>
        PERSONA_MODERATION_SUBJECT.whereNotTakenDown(expressionFor, {
          parameterName: 'subprofileSubjectType',
        }),
      ).toThrow('an expression row needs an explicit innerAlias');
    });
  });

  describe('listing', () => {
    it('matches both subject types and the slug key', () => {
      expect(LISTING_MODERATION_SUBJECT.notTakenDownSql('listing')).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "listing_moderation" WHERE "listing_moderation"."subject_type" IN (\'business\', \'listing\') AND "listing_moderation"."subject_id" = "listing"."slug" AND ("listing_moderation"."hidden_at" IS NOT NULL OR "listing_moderation"."removed_at" IS NOT NULL))',
      );
    });

    it('binds the subject types as one array parameter in whereNotTakenDown', () => {
      expect(
        LISTING_MODERATION_SUBJECT.whereNotTakenDown('listing', {
          parameterName: 'listingSubjectTypes',
        }),
      ).toEqual({
        sql: 'NOT EXISTS (SELECT 1 FROM "content_moderation" "listing_moderation" WHERE "listing_moderation"."subject_type" IN (:...listingSubjectTypes) AND "listing_moderation"."subject_id" = "listing"."slug" AND ("listing_moderation"."hidden_at" IS NOT NULL OR "listing_moderation"."removed_at" IS NOT NULL))',
        parameters: { listingSubjectTypes: ['business', 'listing'] },
      });
    });

    it('leaves the text slug key of an expression row uncast', () => {
      expect(
        LISTING_MODERATION_SUBJECT.notTakenDownSql(
          (column) => `Listing.${column}`,
          { innerAlias: 'listing_takedown' },
        ),
      ).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "listing_takedown" WHERE "listing_takedown"."subject_type" IN (\'business\', \'listing\') AND "listing_takedown"."subject_id" = Listing.slug AND ("listing_takedown"."hidden_at" IS NOT NULL OR "listing_takedown"."removed_at" IS NOT NULL))',
      );
    });
  });

  describe('member', () => {
    it('matches the slug or the user id as text', () => {
      expect(MEMBER_MODERATION_SUBJECT.notTakenDownSql('member_profile')).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "member_profile_moderation" WHERE "member_profile_moderation"."subject_type" = \'member\' AND "member_profile_moderation"."subject_id" IN ("member_profile"."slug", "member_profile"."user_id"::text) AND ("member_profile_moderation"."hidden_at" IS NOT NULL OR "member_profile_moderation"."removed_at" IS NOT NULL))',
      );
    });

    it('casts only the uuid key of an expression row', () => {
      expect(
        MEMBER_MODERATION_SUBJECT.notTakenDownSql(
          (column) => `member_profile.${column}`,
          { innerAlias: 'member_takedown' },
        ),
      ).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "member_takedown" WHERE "member_takedown"."subject_type" = \'member\' AND "member_takedown"."subject_id" IN (member_profile.slug, CAST(member_profile.user_id AS text)) AND ("member_takedown"."hidden_at" IS NOT NULL OR "member_takedown"."removed_at" IS NOT NULL))',
      );
    });
  });

  describe('post', () => {
    it('reads removed_at alone under the removed rule', () => {
      const removedOnly = POST_MODERATION_SUBJECT.notTakenDownSql('p', {
        rule: 'removed',
        innerAlias: 'cm',
      });
      expect(removedOnly).toBe(
        'NOT EXISTS (SELECT 1 FROM "content_moderation" "cm" WHERE "cm"."subject_type" IN (\'post\', \'reply\') AND "cm"."subject_id" = "p"."id"::text AND "cm"."removed_at" IS NOT NULL)',
      );
      expect(removedOnly).not.toContain('hidden_at');
    });

    it('renders the removed takedown test under EXISTS', () => {
      expect(
        POST_MODERATION_SUBJECT.takenDownSql('rp', {
          rule: 'removed',
          innerAlias: 'cm',
        }),
      ).toBe(
        'EXISTS (SELECT 1 FROM "content_moderation" "cm" WHERE "cm"."subject_type" IN (\'post\', \'reply\') AND "cm"."subject_id" = "rp"."id"::text AND "cm"."removed_at" IS NOT NULL)',
      );
    });
  });

  describe('identifier guard', () => {
    it('throws on an alias that is not a plain identifier', () => {
      expect(() =>
        PERSONA_MODERATION_SUBJECT.notTakenDownSql('persona" OR 1=1 --'),
      ).toThrow(
        'Moderation subject SQL refused: the alias "persona" OR 1=1 --" is not a plain SQL identifier',
      );
      expect(() => LISTING_MODERATION_SUBJECT.takenDownSql('1listing')).toThrow(
        'the alias "1listing" is not a plain SQL identifier',
      );
    });

    it('throws on an inner alias that is not a plain identifier', () => {
      expect(() =>
        MEMBER_MODERATION_SUBJECT.notTakenDownSql('member_profile', {
          innerAlias: 'member-moderation',
        }),
      ).toThrow(
        'Moderation subject SQL refused: the inner alias "member-moderation" is not a plain SQL identifier',
      );
    });

    it('throws on a parameter name that is not a plain identifier', () => {
      expect(() =>
        POST_MODERATION_SUBJECT.whereNotTakenDown('p', {
          parameterName: 'post types',
        }),
      ).toThrow(
        'Moderation subject SQL refused: the parameter name "post types" is not a plain SQL identifier',
      );
    });
  });
});

describe('moderation subject row checks', () => {
  describe('persona', () => {
    it('reads one state with stateFor for a single isTakenDown check', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([[HIDDEN_PERSONA.id, HIDDEN_STATE]]),
      );

      expect(
        await PERSONA_MODERATION_SUBJECT.isTakenDown(
          moderation,
          HIDDEN_PERSONA,
        ),
      ).toBe(true);
      expect(reads.stateFor).toHaveBeenCalledTimes(1);
      expect(reads.stateFor).toHaveBeenCalledWith(
        'subprofile',
        HIDDEN_PERSONA.id,
      );
      expect(reads.statesFor).not.toHaveBeenCalled();
      expect(reads.statesForAnyType).not.toHaveBeenCalled();
    });

    it('reads a page with statesFor when takenDownAmong holds one row', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([[HIDDEN_PERSONA.id, HIDDEN_STATE]]),
      );

      const takenDown = await PERSONA_MODERATION_SUBJECT.takenDownAmong(
        moderation,
        [HIDDEN_PERSONA],
      );

      expect([...takenDown]).toEqual([HIDDEN_PERSONA]);
      expect(reads.statesFor).toHaveBeenCalledTimes(1);
      expect(reads.statesFor).toHaveBeenCalledWith('subprofile', [
        HIDDEN_PERSONA.id,
      ]);
      expect(reads.stateFor).not.toHaveBeenCalled();
    });

    it('reads a page with statesFor when dropTakenDown holds one row', async () => {
      const { reads, moderation } = moderationAnswering(new Map());

      expect(
        await PERSONA_MODERATION_SUBJECT.dropTakenDown(moderation, [
          CLEAR_PERSONA,
        ]),
      ).toEqual([CLEAR_PERSONA]);
      expect(reads.statesFor).toHaveBeenCalledWith('subprofile', [
        CLEAR_PERSONA.id,
      ]);
      expect(reads.stateFor).not.toHaveBeenCalled();
    });

    it('reads every row in one statesFor call and keeps input order', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([
          [HIDDEN_PERSONA.id, HIDDEN_STATE],
          [REMOVED_PERSONA.id, REMOVED_STATE],
        ]),
      );
      const secondClearPersona = {
        id: 'a1000000-0000-4000-8000-000000000004',
      };

      const kept = await PERSONA_MODERATION_SUBJECT.dropTakenDown(moderation, [
        secondClearPersona,
        HIDDEN_PERSONA,
        CLEAR_PERSONA,
        REMOVED_PERSONA,
      ]);

      expect(kept).toEqual([secondClearPersona, CLEAR_PERSONA]);
      expect(reads.statesFor).toHaveBeenCalledTimes(1);
      expect(reads.statesFor).toHaveBeenCalledWith('subprofile', [
        secondClearPersona.id,
        HIDDEN_PERSONA.id,
        CLEAR_PERSONA.id,
        REMOVED_PERSONA.id,
      ]);
      expect(reads.stateFor).not.toHaveBeenCalled();
    });

    it('ignores a hidden-only state under the removed rule', async () => {
      const { moderation } = moderationAnswering(
        new Map([
          [HIDDEN_PERSONA.id, HIDDEN_STATE],
          [REMOVED_PERSONA.id, REMOVED_ONLY_STATE],
        ]),
      );
      const rows = [CLEAR_PERSONA, HIDDEN_PERSONA, REMOVED_PERSONA];

      expect(
        await PERSONA_MODERATION_SUBJECT.dropTakenDown(
          moderation,
          rows,
          'removed',
        ),
      ).toEqual([CLEAR_PERSONA, HIDDEN_PERSONA]);
      expect(
        await PERSONA_MODERATION_SUBJECT.isTakenDown(
          moderation,
          HIDDEN_PERSONA,
          'removed',
        ),
      ).toBe(false);
      expect(
        await PERSONA_MODERATION_SUBJECT.dropTakenDown(moderation, rows),
      ).toEqual([CLEAR_PERSONA]);
    });

    it('calls no read for an empty input', async () => {
      const { reads, moderation } = moderationAnswering(new Map());

      expect(
        await PERSONA_MODERATION_SUBJECT.dropTakenDown(moderation, []),
      ).toEqual([]);
      expect(
        (await PERSONA_MODERATION_SUBJECT.takenDownAmong(moderation, [])).size,
      ).toBe(0);
      expect(reads.stateFor).not.toHaveBeenCalled();
      expect(reads.statesFor).not.toHaveBeenCalled();
      expect(reads.statesForAnyType).not.toHaveBeenCalled();
    });
  });

  describe('listing', () => {
    it('reads both subject types with statesForAnyType for one row', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([[HIDDEN_LISTING.slug, HIDDEN_STATE]]),
      );

      expect(
        await LISTING_MODERATION_SUBJECT.isTakenDown(
          moderation,
          HIDDEN_LISTING,
        ),
      ).toBe(true);
      expect(reads.statesForAnyType).toHaveBeenCalledTimes(1);
      expect(reads.statesForAnyType).toHaveBeenCalledWith(
        ['business', 'listing'],
        [HIDDEN_LISTING.slug],
      );
      expect(reads.stateFor).not.toHaveBeenCalled();
      expect(reads.statesFor).not.toHaveBeenCalled();
    });

    it('reads both subject types with statesForAnyType for many rows', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([[HIDDEN_LISTING.slug, HIDDEN_STATE]]),
      );

      expect(
        await LISTING_MODERATION_SUBJECT.dropTakenDown(moderation, [
          HIDDEN_LISTING,
          CLEAR_LISTING,
        ]),
      ).toEqual([CLEAR_LISTING]);
      expect(reads.statesForAnyType).toHaveBeenCalledTimes(1);
      expect(reads.statesForAnyType).toHaveBeenCalledWith(
        ['business', 'listing'],
        [HIDDEN_LISTING.slug, CLEAR_LISTING.slug],
      );
      expect(reads.stateFor).not.toHaveBeenCalled();
      expect(reads.statesFor).not.toHaveBeenCalled();
    });

    it('calls no read for an empty input', async () => {
      const { reads, moderation } = moderationAnswering(new Map());

      expect(
        await LISTING_MODERATION_SUBJECT.dropTakenDown(moderation, []),
      ).toEqual([]);
      expect(reads.statesForAnyType).not.toHaveBeenCalled();
    });
  });

  describe('member', () => {
    it('reads both keys of one member with statesFor', async () => {
      const { reads, moderation } = moderationAnswering(new Map());

      expect(
        await MEMBER_MODERATION_SUBJECT.isTakenDown(moderation, CLEAR_MEMBER),
      ).toBe(false);
      expect(reads.statesFor).toHaveBeenCalledTimes(1);
      expect(reads.statesFor).toHaveBeenCalledWith('member', [
        CLEAR_MEMBER.slug,
        CLEAR_MEMBER.userId,
      ]);
      expect(reads.stateFor).not.toHaveBeenCalled();
      expect(reads.statesForAnyType).not.toHaveBeenCalled();
    });

    it('counts a takedown filed under either key', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([
          [MEMBER_HIDDEN_BY_SLUG.slug, HIDDEN_STATE],
          [MEMBER_REMOVED_BY_USER_ID.userId, REMOVED_STATE],
        ]),
      );

      expect(
        await MEMBER_MODERATION_SUBJECT.isTakenDown(
          moderation,
          MEMBER_HIDDEN_BY_SLUG,
        ),
      ).toBe(true);
      expect(
        await MEMBER_MODERATION_SUBJECT.isTakenDown(
          moderation,
          MEMBER_REMOVED_BY_USER_ID,
        ),
      ).toBe(true);
      expect(
        await MEMBER_MODERATION_SUBJECT.dropTakenDown(moderation, [
          MEMBER_HIDDEN_BY_SLUG,
          CLEAR_MEMBER,
          MEMBER_REMOVED_BY_USER_ID,
        ]),
      ).toEqual([CLEAR_MEMBER]);
      expect(reads.statesFor).toHaveBeenLastCalledWith('member', [
        MEMBER_HIDDEN_BY_SLUG.slug,
        MEMBER_HIDDEN_BY_SLUG.userId,
        CLEAR_MEMBER.slug,
        CLEAR_MEMBER.userId,
        MEMBER_REMOVED_BY_USER_ID.slug,
        MEMBER_REMOVED_BY_USER_ID.userId,
      ]);
      expect(reads.stateFor).not.toHaveBeenCalled();
    });

    it('keeps a member hidden by slug under the removed rule', async () => {
      const { moderation } = moderationAnswering(
        new Map([
          [MEMBER_HIDDEN_BY_SLUG.slug, HIDDEN_STATE],
          [MEMBER_REMOVED_BY_USER_ID.userId, REMOVED_ONLY_STATE],
        ]),
      );

      expect(
        await MEMBER_MODERATION_SUBJECT.dropTakenDown(
          moderation,
          [MEMBER_HIDDEN_BY_SLUG, MEMBER_REMOVED_BY_USER_ID],
          'removed',
        ),
      ).toEqual([MEMBER_HIDDEN_BY_SLUG]);
    });
  });

  describe('post', () => {
    it('reads post and reply types with statesForAnyType', async () => {
      const { reads, moderation } = moderationAnswering(
        new Map([[HIDDEN_POST.id, HIDDEN_STATE]]),
      );

      const takenDown = await POST_MODERATION_SUBJECT.takenDownAmong(
        moderation,
        [CLEAR_POST, HIDDEN_POST],
      );

      expect([...takenDown]).toEqual([HIDDEN_POST]);
      expect(reads.statesForAnyType).toHaveBeenCalledWith(
        ['post', 'reply'],
        [CLEAR_POST.id, HIDDEN_POST.id],
      );
      expect(
        (
          await POST_MODERATION_SUBJECT.takenDownAmong(
            moderation,
            [CLEAR_POST, HIDDEN_POST],
            'removed',
          )
        ).size,
      ).toBe(0);
    });
  });
});

describe('isTakenDownState', () => {
  it('is false for a missing state under either rule', () => {
    expect(isTakenDownState(undefined)).toBe(false);
    expect(isTakenDownState(undefined, 'removed')).toBe(false);
  });

  it('counts hidden or removed under withheld and removed alone under removed', () => {
    expect(isTakenDownState(VISIBLE_STATE)).toBe(false);
    expect(isTakenDownState(HIDDEN_STATE)).toBe(true);
    expect(isTakenDownState(HIDDEN_STATE, 'removed')).toBe(false);
    expect(isTakenDownState(REMOVED_ONLY_STATE)).toBe(true);
    expect(isTakenDownState(REMOVED_ONLY_STATE, 'removed')).toBe(true);
    expect(isTakenDownState(REMOVED_STATE, 'removed')).toBe(true);
  });
});
