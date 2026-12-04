import { PERSONA_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import {
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
} from './entities/subprofile.entity';
import {
  personaCreatorActiveSql,
  unlinkedPersonaSql,
} from './persona-creator-gates';
import {
  isPersonaPubliclyVisible,
  PERSONA_PUBLIC_VISIBILITY,
  personaPublicVisibilitySql,
  PersonaPublicVisibilityVariant,
  PersonaVisibilityClause,
  PersonaVisibilityFacts,
  personaVisibilityRefusal,
} from './persona-public-visibility';

const VARIANTS: readonly PersonaPublicVisibilityVariant[] = [
  'listenableState',
  'listenable',
  'previewable',
  'teamEligible',
  'signedOutPage',
  'followedByViewer',
  'linkedActivity',
];

const ALL_CLAUSES: readonly PersonaVisibilityClause[] = [
  'present',
  'published',
  'hasHandle',
  'open',
  'openOrNetwork',
  'unlinked',
  'linked',
  'notTakenDown',
  'creatorActive',
];

/** The clause lists as they stand today, in row-check order. */
const EXPECTED_CLAUSES: Record<
  PersonaPublicVisibilityVariant,
  readonly PersonaVisibilityClause[]
> = {
  listenableState: [
    'published',
    'present',
    'hasHandle',
    'open',
    'notTakenDown',
  ],
  listenable: [
    'published',
    'present',
    'hasHandle',
    'open',
    'notTakenDown',
    'creatorActive',
  ],
  previewable: ['present', 'notTakenDown'],
  teamEligible: [
    'published',
    'present',
    'hasHandle',
    'openOrNetwork',
    'notTakenDown',
    'creatorActive',
  ],
  signedOutPage: [
    'creatorActive',
    'present',
    'published',
    'open',
    'unlinked',
    'notTakenDown',
  ],
  followedByViewer: [
    'published',
    'open',
    'present',
    'notTakenDown',
    'creatorActive',
  ],
  linkedActivity: [
    'published',
    'open',
    'linked',
    'present',
    'notTakenDown',
    'creatorActive',
  ],
};

const PERSONA_ALIAS = 'persona';

/** Each clause over the alias `persona` with the default options. */
const CLAUSE_SQL: Record<PersonaVisibilityClause, string> = {
  present: '"persona"."removed_at" IS NULL',
  published: `"persona"."status" = 'published'`,
  hasHandle: '"persona"."handle" IS NOT NULL',
  open: `"persona"."visibility" = 'open'`,
  openOrNetwork: `"persona"."visibility" IN ('open', 'network')`,
  unlinked: `"persona"."link_visibility" = 'unlinked'`,
  linked: `"persona"."link_visibility" = 'linked'`,
  notTakenDown: `NOT EXISTS (SELECT 1 FROM "content_moderation" "persona_moderation" WHERE "persona_moderation"."subject_type" = 'subprofile' AND "persona_moderation"."subject_id" = "persona"."id"::text AND ("persona_moderation"."hidden_at" IS NOT NULL OR "persona_moderation"."removed_at" IS NOT NULL))`,
  creatorActive: personaCreatorActiveSql(PERSONA_ALIAS),
};

function clausesOf(
  variant: PersonaPublicVisibilityVariant,
): readonly PersonaVisibilityClause[] {
  return PERSONA_PUBLIC_VISIBILITY[variant];
}

function sortedClauses(
  clauses: readonly PersonaVisibilityClause[],
): PersonaVisibilityClause[] {
  return [...clauses].sort();
}

/** A persona every clause of `variant` passes. The link setting is the one
 *  the variant asks for: linked for `linkedActivity`, unlinked otherwise. */
function visibleFactsFor(
  variant: PersonaPublicVisibilityVariant,
): PersonaVisibilityFacts {
  return {
    status: SubprofileStatus.Published,
    removedAt: null,
    handle: 'visible-handle',
    visibility: SubprofileVisibility.Open,
    linkVisibility:
      variant === 'linkedActivity'
        ? SubprofileLinkVisibility.Linked
        : SubprofileLinkVisibility.Unlinked,
    isCreatorActive: true,
    isTakenDown: false,
  };
}

/** The fact change that fails one clause and leaves every other clause of a
 *  variant passing (no variant lists both open and openOrNetwork, or both
 *  linked and unlinked). */
const FAILING_FACTS: Record<
  PersonaVisibilityClause,
  Partial<PersonaVisibilityFacts>
> = {
  present: { removedAt: new Date('2026-12-01T09:00:00.000Z') },
  published: { status: SubprofileStatus.Draft },
  hasHandle: { handle: null },
  open: { visibility: SubprofileVisibility.Network },
  openOrNetwork: { visibility: SubprofileVisibility.Private },
  unlinked: { linkVisibility: SubprofileLinkVisibility.Linked },
  linked: { linkVisibility: SubprofileLinkVisibility.Unlinked },
  notTakenDown: { isTakenDown: true },
  creatorActive: { isCreatorActive: false },
};

function factsFailing(
  variant: PersonaPublicVisibilityVariant,
  failingClauses: readonly PersonaVisibilityClause[],
): PersonaVisibilityFacts {
  return failingClauses.reduce<PersonaVisibilityFacts>(
    (facts, clause) => ({ ...facts, ...FAILING_FACTS[clause] }),
    visibleFactsFor(variant),
  );
}

/** The variants that show a persona built from `visibleFactsFor` plus
 *  `change`. */
function passingVariants(
  change: Partial<PersonaVisibilityFacts>,
): PersonaPublicVisibilityVariant[] {
  return VARIANTS.filter((variant) =>
    isPersonaPubliclyVisible(variant, {
      ...visibleFactsFor(variant),
      ...change,
    }),
  );
}

describe('PERSONA_PUBLIC_VISIBILITY', () => {
  it('names exactly the seven variants', () => {
    expect(Object.keys(PERSONA_PUBLIC_VISIBILITY).sort()).toEqual(
      [...VARIANTS].sort(),
    );
  });

  it.each(VARIANTS)('%s lists its clauses in row-check order', (variant) => {
    expect(clausesOf(variant)).toEqual(EXPECTED_CLAUSES[variant]);
  });

  it.each(VARIANTS)('%s names each clause once', (variant) => {
    expect(new Set(clausesOf(variant)).size).toBe(clausesOf(variant).length);
  });
});

describe('personaPublicVisibilitySql', () => {
  it.each(VARIANTS)(
    '%s renders its clauses ANDed in list order inside parentheses',
    (variant) => {
      const expectedSql = `(${EXPECTED_CLAUSES[variant]
        .map((clause) => CLAUSE_SQL[clause])
        .join(' AND ')})`;
      expect(personaPublicVisibilitySql(variant, PERSONA_ALIAS)).toBe(
        expectedSql,
      );
    },
  );

  it.each(VARIANTS)(
    '%s contains each listed clause and leaves every other clause out',
    (variant) => {
      const sql = personaPublicVisibilitySql(variant, PERSONA_ALIAS);
      for (const clause of ALL_CLAUSES) {
        const isListed = EXPECTED_CLAUSES[variant].includes(clause);
        expect({
          clause,
          isContained: sql.includes(CLAUSE_SQL[clause]),
        }).toEqual({ clause, isContained: isListed });
      }
    },
  );

  it('renders the takedown clause through PERSONA_MODERATION_SUBJECT', () => {
    expect(CLAUSE_SQL.notTakenDown).toBe(
      PERSONA_MODERATION_SUBJECT.notTakenDownSql(PERSONA_ALIAS),
    );
  });

  it('listenable carries the creator gate verbatim and open visibility alone', () => {
    const sql = personaPublicVisibilitySql('listenable', PERSONA_ALIAS);
    expect(sql).toContain(personaCreatorActiveSql(PERSONA_ALIAS));
    expect(sql).toContain(`"persona"."visibility" = 'open'`);
    expect(sql).not.toContain(`'network'`);
  });

  it('listenableState leaves the creator account out', () => {
    const sql = personaPublicVisibilitySql('listenableState', PERSONA_ALIAS);
    expect(sql).not.toContain('"users"');
    expect(sql).not.toContain('persona_creator');
  });

  it('previewable reads neither status nor visibility', () => {
    const sql = personaPublicVisibilitySql('previewable', PERSONA_ALIAS);
    expect(sql).not.toContain('"status"');
    expect(sql).not.toContain('"visibility"');
    expect(sql).not.toContain('"handle"');
    expect(sql).not.toContain('"users"');
  });

  it('teamEligible with alias-scoped inner names renders the owner subquery and open or network', () => {
    const sql = personaPublicVisibilitySql('teamEligible', 'persona', {
      creatorAlias: 'persona_owner',
      moderationAlias: 'persona_moderation',
    });
    expect(sql).toContain(
      `EXISTS (SELECT 1 FROM "users" "persona_owner" WHERE "persona_owner"."id" = "persona"."user_id" AND "persona_owner"."status" = 'active')`,
    );
    expect(sql).toContain(`IN ('open', 'network')`);
    expect(sql).toContain('"content_moderation" "persona_moderation"');
    expect(sql).not.toContain('persona_creator');
  });

  it('signedOutPage over sp holds the unlinked clause of unlinkedPersonaSql', () => {
    const sql = personaPublicVisibilitySql('signedOutPage', 'sp');
    expect(sql).toContain(`"sp"."link_visibility" = 'unlinked'`);
    expect(sql).toContain(unlinkedPersonaSql('sp'));
    expect(sql).toContain(personaCreatorActiveSql('sp'));
  });

  it('linkedActivity holds the linked clause and the creator gate verbatim', () => {
    const sql = personaPublicVisibilitySql('linkedActivity', PERSONA_ALIAS);
    expect(sql).toContain(`"persona"."link_visibility" = 'linked'`);
    expect(sql).toContain(personaCreatorActiveSql(PERSONA_ALIAS));
  });

  it('defaults the takedown subquery alias to <alias>_moderation', () => {
    const sql = personaPublicVisibilitySql('previewable', 'sp');
    expect(sql).toContain('"content_moderation" "sp_moderation"');
    expect(sql).toContain(`"sp_moderation"."subject_id" = "sp"."id"::text`);
  });

  it('uses the given takedown subquery alias', () => {
    const sql = personaPublicVisibilitySql('followedByViewer', 'sp', {
      moderationAlias: 'cm',
    });
    expect(sql).toContain('"content_moderation" "cm"');
    expect(sql).not.toContain('sp_moderation');
  });

  it('keeps the fixed persona_creator alias while no creator alias is given', () => {
    expect(
      personaPublicVisibilitySql('followedByViewer', 'sp', {
        moderationAlias: 'cm',
      }),
    ).toContain(personaCreatorActiveSql('sp'));
  });
});

describe('personaVisibilityRefusal and isPersonaPubliclyVisible', () => {
  it.each(VARIANTS)(
    '%s shows a persona that passes every clause',
    (variant) => {
      expect(personaVisibilityRefusal(variant, visibleFactsFor(variant))).toBe(
        null,
      );
      expect(isPersonaPubliclyVisible(variant, visibleFactsFor(variant))).toBe(
        true,
      );
    },
  );

  const variantClausePairs: [
    PersonaPublicVisibilityVariant,
    PersonaVisibilityClause,
  ][] = VARIANTS.flatMap((variant) =>
    clausesOf(variant).map(
      (clause): [PersonaPublicVisibilityVariant, PersonaVisibilityClause] => [
        variant,
        clause,
      ],
    ),
  );

  it.each(variantClausePairs)(
    '%s refuses on %s when that clause alone fails',
    (variant, clause) => {
      const facts = factsFailing(variant, [clause]);
      expect(personaVisibilityRefusal(variant, facts)).toBe(clause);
      expect(isPersonaPubliclyVisible(variant, facts)).toBe(false);
    },
  );

  it.each(VARIANTS)(
    '%s reports the first failing clause in list order',
    (variant) => {
      const clauses = clausesOf(variant);
      clauses.forEach((clause, index) => {
        const failingClauses = clauses.slice(index);
        expect(
          personaVisibilityRefusal(
            variant,
            factsFailing(variant, failingClauses),
          ),
        ).toBe(clause);
      });
    },
  );

  it('signedOutPage refuses an inactive creator who is also removed on creatorActive first', () => {
    const facts: PersonaVisibilityFacts = {
      ...visibleFactsFor('signedOutPage'),
      isCreatorActive: false,
      removedAt: new Date('2026-12-01T09:00:00.000Z'),
    };
    expect(personaVisibilityRefusal('signedOutPage', facts)).toBe(
      'creatorActive',
    );
  });

  it('network visibility passes teamEligible and previewable alone', () => {
    expect(
      passingVariants({ visibility: SubprofileVisibility.Network }),
    ).toEqual(['previewable', 'teamEligible']);
  });

  it('network visibility passes teamEligible alone among the variants that read visibility', () => {
    const visibilityVariants = VARIANTS.filter((variant) =>
      clausesOf(variant).some(
        (clause) => clause === 'open' || clause === 'openOrNetwork',
      ),
    );
    expect(
      passingVariants({ visibility: SubprofileVisibility.Network }).filter(
        (variant) => visibilityVariants.includes(variant),
      ),
    ).toEqual(['teamEligible']);
  });

  it('private visibility passes previewable alone', () => {
    expect(
      passingVariants({ visibility: SubprofileVisibility.Private }),
    ).toEqual(['previewable']);
  });

  it('a draft passes previewable alone', () => {
    expect(passingVariants({ status: SubprofileStatus.Draft })).toEqual([
      'previewable',
    ]);
  });

  it('a null handle fails the three handle variants and passes the other four', () => {
    expect(passingVariants({ handle: null })).toEqual([
      'previewable',
      'signedOutPage',
      'followedByViewer',
      'linkedActivity',
    ]);
    for (const variant of [
      'listenableState',
      'listenable',
      'teamEligible',
    ] as const) {
      expect(
        personaVisibilityRefusal(variant, {
          ...visibleFactsFor(variant),
          handle: null,
        }),
      ).toBe('hasHandle');
    }
  });

  it('a linked persona fails signedOutPage alone and passes linkedActivity', () => {
    expect(
      passingVariants({ linkVisibility: SubprofileLinkVisibility.Linked }),
    ).toEqual([
      'listenableState',
      'listenable',
      'previewable',
      'teamEligible',
      'followedByViewer',
      'linkedActivity',
    ]);
    expect(
      personaVisibilityRefusal('signedOutPage', {
        ...visibleFactsFor('signedOutPage'),
        linkVisibility: SubprofileLinkVisibility.Linked,
      }),
    ).toBe('unlinked');
  });

  it('an unlinked persona fails linkedActivity alone', () => {
    expect(
      passingVariants({ linkVisibility: SubprofileLinkVisibility.Unlinked }),
    ).toEqual([
      'listenableState',
      'listenable',
      'previewable',
      'teamEligible',
      'signedOutPage',
      'followedByViewer',
    ]);
  });

  it('an inactive creator fails the five creator variants and passes the other two', () => {
    expect(passingVariants({ isCreatorActive: false })).toEqual([
      'listenableState',
      'previewable',
    ]);
  });

  // F34: a creator handoff leaves the "Published a persona" row on the former
  // creator's profile while `user_id` moves to a successor. A successor who
  // is inactive (picked when nobody active remains, or suspended later) must
  // take the row off that profile, as every other public read hides it.
  it('linkedActivity refuses a linked persona whose creator after a handoff is inactive', () => {
    const facts: PersonaVisibilityFacts = {
      ...visibleFactsFor('linkedActivity'),
      isCreatorActive: false,
    };
    expect(personaVisibilityRefusal('linkedActivity', facts)).toBe(
      'creatorActive',
    );
    expect(isPersonaPubliclyVisible('linkedActivity', facts)).toBe(false);
  });

  it('a takedown fails all seven variants on notTakenDown', () => {
    expect(passingVariants({ isTakenDown: true })).toEqual([]);
    for (const variant of VARIANTS) {
      expect(
        personaVisibilityRefusal(variant, {
          ...visibleFactsFor(variant),
          isTakenDown: true,
        }),
      ).toBe('notTakenDown');
    }
  });

  it('a removed persona fails all seven variants', () => {
    expect(
      passingVariants({ removedAt: new Date('2026-12-01T09:00:00.000Z') }),
    ).toEqual([]);
  });
});

describe('variant equivalences documented in the module header', () => {
  it('listenable is listenableState followed by creatorActive', () => {
    expect(clausesOf('listenable')).toEqual([
      ...clausesOf('listenableState'),
      'creatorActive',
    ]);
    const stateSql = personaPublicVisibilitySql(
      'listenableState',
      PERSONA_ALIAS,
    );
    expect(personaPublicVisibilitySql('listenable', PERSONA_ALIAS)).toBe(
      `${stateSql.slice(0, -1)} AND ${personaCreatorActiveSql(PERSONA_ALIAS)})`,
    );
  });

  it('followedByViewer holds the clauses of listenable less hasHandle', () => {
    expect(sortedClauses(clausesOf('followedByViewer'))).toEqual(
      sortedClauses(
        clausesOf('listenable').filter((clause) => clause !== 'hasHandle'),
      ),
    );
  });

  it('signedOutPage holds the clauses of followedByViewer plus unlinked', () => {
    expect(sortedClauses(clausesOf('signedOutPage'))).toEqual(
      sortedClauses([...clausesOf('followedByViewer'), 'unlinked']),
    );
  });

  it('linkedActivity holds the clauses of followedByViewer plus linked', () => {
    expect(sortedClauses(clausesOf('linkedActivity'))).toEqual(
      sortedClauses([...clausesOf('followedByViewer'), 'linked']),
    );
  });

  it('teamEligible holds the clauses of listenable with openOrNetwork for open', () => {
    expect(sortedClauses(clausesOf('teamEligible'))).toEqual(
      sortedClauses(
        clausesOf('listenable').map((clause) =>
          clause === 'open' ? 'openOrNetwork' : clause,
        ),
      ),
    );
  });

  it.each(VARIANTS)(
    '%s holds the previewable clauses present and notTakenDown',
    (variant) => {
      expect(clausesOf(variant)).toEqual(
        expect.arrayContaining([...clausesOf('previewable')]),
      );
    },
  );

  it('no two variants share an identical clause set today', () => {
    const variantsByClauseSet = new Map<
      string,
      PersonaPublicVisibilityVariant[]
    >();
    for (const variant of VARIANTS) {
      const key = sortedClauses(clausesOf(variant)).join(',');
      variantsByClauseSet.set(key, [
        ...(variantsByClauseSet.get(key) ?? []),
        variant,
      ]);
    }
    const sharedClauseSets = [...variantsByClauseSet.values()].filter(
      (variants) => variants.length > 1,
    );
    expect(sharedClauseSets).toEqual([]);
  });
});
