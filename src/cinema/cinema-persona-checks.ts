import type { EntityManager } from 'typeorm';
import { CINEMA_CURATOR_PERSONA_KIND, cinemaError } from './cinema.constants';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaPersonaRef,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
} from './cinema-response';
import { linkableCinemaPersonaSql } from './cinema-visibility';

/** `$1` is a persona id. Yields the persona row only while it passes the
 *  listenable rule (published, open to everyone, has a handle, clear of
 *  moderation, creator active). */
export const LINKABLE_PERSONA_SQL = `SELECT ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "subprofiles" "persona"
 WHERE "persona"."id" = $1
   AND ${linkableCinemaPersonaSql('persona')}`;

type PersonaQueryRunner = { query: EntityManager['query'] };

export async function findLinkablePersona(
  runner: PersonaQueryRunner,
  personaId: string,
): Promise<CinemaPersonaRef | null> {
  const rows = await runner.query<CinemaPersonaRow[]>(LINKABLE_PERSONA_SQL, [
    personaId,
  ]);
  const row = rows[0];
  return row ? toCinemaPersonaRef(row) : null;
}

/**
 * The persona a staff write wants to link, or a 422 naming why it cannot be:
 * `cinema_persona_not_linkable` when it is missing or fails the listenable
 * rule, `cinema_curator_persona_kind` when a curator is required and the
 * persona is another kind.
 */
export async function assertLinkablePersona(
  runner: PersonaQueryRunner,
  personaId: string,
  options?: { requiredKind?: 'curator' },
): Promise<CinemaPersonaRef> {
  const persona = await findLinkablePersona(runner, personaId);
  if (!persona) {
    throw cinemaError('cinema_persona_not_linkable');
  }
  if (
    options?.requiredKind === 'curator' &&
    persona.kind !== CINEMA_CURATOR_PERSONA_KIND
  ) {
    throw cinemaError('cinema_curator_persona_kind');
  }
  return persona;
}
