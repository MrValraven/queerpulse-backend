import { UserStatus } from '../users/entities/user.entity';
import { PERSONA_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import {
  Subprofile,
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
} from './entities/subprofile.entity';
import {
  personaCreatorActiveSql,
  unlinkedPersonaSql,
} from './persona-creator-gates';

/**
 * Every spelling of "this persona is shown" in one place, as named variants.
 * Each variant is a list of clauses, and each clause is defined once with an
 * SQL form and a row form, so a variant's query and its check on a loaded
 * persona cannot drift apart. Variants that differ today stay different:
 *
 * | Variant            | Today                                                     |
 * |--------------------|-----------------------------------------------------------|
 * | `listenableState`  | `listenablePersonaStateSql` (Studio stored-state writes)   |
 * | `listenable`       | `listenablePersonaSql`, `linkableCinemaPersonaSql`, made-together list |
 * | `previewable`      | `previewablePersonaSql`, `chosenPersonaShowableSql`        |
 * | `teamEligible`     | `eligiblePersonaSql` ("Meet the team")                     |
 * | `signedOutPage`    | persona page public copies (`persona.eligibility.ts`)      |
 * | `followedByViewer` | the viewer's followed personas list                        |
 * | `linkedActivity`   | activity feed persona authors (`publicPersonaIds`)         |
 *
 * The single persona page (`SubprofilePublicReadService.assertPublicViewVisible`)
 * stays an ordered gate: its answer depends on the viewer and each step
 * refuses differently (404, 403 removed, 403 private, 403 members only). Its
 * takedown step reads `PERSONA_MODERATION_SUBJECT`.
 *
 * Blocks and member hides bind a viewer parameter, so every caller applies
 * them separately.
 */
export type PersonaVisibilityClause =
  | 'present'
  | 'published'
  | 'hasHandle'
  | 'open'
  | 'openOrNetwork'
  | 'unlinked'
  | 'linked'
  | 'notTakenDown'
  | 'creatorActive';

const LISTENABLE_STATE_CLAUSES = [
  'published',
  'present',
  'hasHandle',
  'open',
  'notTakenDown',
] as const satisfies readonly PersonaVisibilityClause[];

/** The named variants, each a clause list in its row-check order. */
export const PERSONA_PUBLIC_VISIBILITY = {
  listenableState: LISTENABLE_STATE_CLAUSES,
  listenable: [...LISTENABLE_STATE_CLAUSES, 'creatorActive'],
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
  // `creatorActive` (F34): a creator handoff leaves the "Published a persona"
  // row on the former creator's profile while the persona's `user_id` moves
  // to a successor, who may be inactive (picked when nobody active remains)
  // or suspended later. The row then names a persona every other public read
  // already hides.
  linkedActivity: [
    'published',
    'open',
    'linked',
    'present',
    'notTakenDown',
    'creatorActive',
  ],
} as const satisfies Record<string, readonly PersonaVisibilityClause[]>;

export type PersonaPublicVisibilityVariant =
  keyof typeof PERSONA_PUBLIC_VISIBILITY;

/** What the row form reads: the persona's own columns, plus the two facts
 *  that live in other tables (its creator's account and its takedown). */
export type PersonaVisibilityFacts = Pick<
  Subprofile,
  'status' | 'removedAt' | 'handle' | 'visibility' | 'linkVisibility'
> & {
  isCreatorActive: boolean;
  isTakenDown: boolean;
};

export interface PersonaVisibilitySqlOptions {
  /** Inner alias of the takedown subquery. Defaults to `<alias>_moderation`. */
  moderationAlias?: string;
  /**
   * Inner alias of the creator account subquery. When unset the clause is
   * `personaCreatorActiveSql`, whose fixed alias is safe for a qualified
   * outer column; set it when a statement needs alias-scoped inner names.
   */
  creatorAlias?: string;
}

interface ClauseSpec {
  sql: (personaAlias: string, options: PersonaVisibilitySqlOptions) => string;
  isMet: (facts: PersonaVisibilityFacts) => boolean;
}

const CLAUSES: Record<PersonaVisibilityClause, ClauseSpec> = {
  present: {
    sql: (alias) => `"${alias}"."removed_at" IS NULL`,
    isMet: (facts) => facts.removedAt === null,
  },
  published: {
    sql: (alias) => `"${alias}"."status" = '${SubprofileStatus.Published}'`,
    isMet: (facts) => facts.status === SubprofileStatus.Published,
  },
  hasHandle: {
    sql: (alias) => `"${alias}"."handle" IS NOT NULL`,
    isMet: (facts) => facts.handle !== null,
  },
  open: {
    sql: (alias) => `"${alias}"."visibility" = '${SubprofileVisibility.Open}'`,
    isMet: (facts) => facts.visibility === SubprofileVisibility.Open,
  },
  openOrNetwork: {
    sql: (alias) =>
      `"${alias}"."visibility" IN ('${SubprofileVisibility.Open}', '${SubprofileVisibility.Network}')`,
    isMet: (facts) =>
      facts.visibility === SubprofileVisibility.Open ||
      facts.visibility === SubprofileVisibility.Network,
  },
  unlinked: {
    sql: (alias) => unlinkedPersonaSql(alias),
    isMet: (facts) =>
      facts.linkVisibility === SubprofileLinkVisibility.Unlinked,
  },
  linked: {
    sql: (alias) =>
      `"${alias}"."link_visibility" = '${SubprofileLinkVisibility.Linked}'`,
    isMet: (facts) => facts.linkVisibility === SubprofileLinkVisibility.Linked,
  },
  notTakenDown: {
    sql: (alias, options) =>
      PERSONA_MODERATION_SUBJECT.notTakenDownSql(alias, {
        innerAlias: options.moderationAlias,
      }),
    isMet: (facts) => !facts.isTakenDown,
  },
  creatorActive: {
    sql: (alias, options) =>
      options.creatorAlias === undefined
        ? personaCreatorActiveSql(alias)
        : `EXISTS (SELECT 1 FROM "users" "${options.creatorAlias}" WHERE "${options.creatorAlias}"."id" = "${alias}"."user_id" AND "${options.creatorAlias}"."status" = '${UserStatus.Active}')`,
    isMet: (facts) => facts.isCreatorActive,
  },
};

/** The variant's clauses ANDed over the persona aliased `personaAlias` (a
 *  literal from the calling module, never member input), in parentheses. */
export function personaPublicVisibilitySql(
  variant: PersonaPublicVisibilityVariant,
  personaAlias: string,
  options: PersonaVisibilitySqlOptions = {},
): string {
  const clauses: readonly PersonaVisibilityClause[] =
    PERSONA_PUBLIC_VISIBILITY[variant];
  return `(${clauses
    .map((clause) => CLAUSES[clause].sql(personaAlias, options))
    .join(' AND ')})`;
}

/** The first clause of the variant the persona fails, in list order, or
 *  `null` when the variant shows it. */
export function personaVisibilityRefusal(
  variant: PersonaPublicVisibilityVariant,
  facts: PersonaVisibilityFacts,
): PersonaVisibilityClause | null {
  const clauses: readonly PersonaVisibilityClause[] =
    PERSONA_PUBLIC_VISIBILITY[variant];
  return clauses.find((clause) => !CLAUSES[clause].isMet(facts)) ?? null;
}

/** The row form of `personaPublicVisibilitySql`. */
export function isPersonaPubliclyVisible(
  variant: PersonaPublicVisibilityVariant,
  facts: PersonaVisibilityFacts,
): boolean {
  return personaVisibilityRefusal(variant, facts) === null;
}
