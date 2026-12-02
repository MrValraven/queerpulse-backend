import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { SubprofilePublicReadService } from '../subprofiles/subprofile-public-read.service';
import {
  CINEMA_CREDIT_ROLES,
  CINEMA_FILMMAKER_PERSONA_KIND,
  CINEMA_LIMITS,
  type CinemaCreditRole,
} from './cinema.constants';
import { personaCreatorClearOfBlocksSql } from './cinema-block-sql';
import { CinemaCardLoader } from './cinema-card-loader.service';
import {
  FILMMAKER_PERSONA_SQL,
  FILMOGRAPHY_SQL,
} from './cinema-people.service';
import { findLinkablePersona } from './cinema-persona-checks';
import {
  EMPTY_CINEMA_PERSONA_FILMS,
  type CinemaFilmographyEntry,
  type CinemaPersonaFilms,
} from './cinema-response';

/** The viewer's visible films of a persona, newest first, capped. `$1` is the
 *  persona id, `$2` the viewer, `$3` the row limit. */
export const PERSONA_FILMS_SQL = `${FILMOGRAPHY_SQL}\n LIMIT $3`;

/** One row while the persona's creator is clear of any block with the viewer
 *  (a persona the viewer is a member of is exempt, and an unlinked persona
 *  never consults the block, SEC-133). `$1` is the persona id, `$2` the
 *  viewer. */
export const PERSONA_CREATOR_CLEAR_SQL = `SELECT 1 FROM "subprofiles" "persona"
 WHERE "persona"."id" = $1
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$2')}`;

interface PersonaFilmRow {
  title_id: string;
  roles: CinemaCreditRole[];
}

function emptyPersonaFilms(): CinemaPersonaFilms {
  return {
    films: [...EMPTY_CINEMA_PERSONA_FILMS.films],
    filmmakerPagePath: EMPTY_CINEMA_PERSONA_FILMS.filmmakerPagePath,
  };
}

/**
 * The films a member's persona carries, for the viewer's own Cinema access.
 * Every refusal answers the same empty list, so the answer never says why a
 * persona shows nothing: unreadable, not listenable, a linked persona blocked
 * with its creator, or simply without films the viewer may see. An unlinked
 * persona answers every viewer the same whoever they blocked (SEC-133).
 */
@Injectable()
export class CinemaPersonaFilmsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cardLoader: CinemaCardLoader,
    private readonly personaRead: SubprofilePublicReadService,
  ) {}

  async listForPersona(
    viewer: CurrentUserData,
    subprofileId: string,
  ): Promise<CinemaPersonaFilms> {
    try {
      await this.personaRead.resolveReadablePersona(subprofileId, viewer);
    } catch (error) {
      if (error instanceof NotFoundException) {
        return emptyPersonaFilms();
      }
      throw error;
    }

    const linkablePersona = await findLinkablePersona(
      this.dataSource,
      subprofileId,
    );
    if (linkablePersona === null) {
      return emptyPersonaFilms();
    }

    const creatorClearRows = await this.dataSource.query<unknown[]>(
      PERSONA_CREATOR_CLEAR_SQL,
      [subprofileId, viewer.userId],
    );
    if (creatorClearRows.length === 0) {
      return emptyPersonaFilms();
    }

    const [films, filmmakerPagePath] = await Promise.all([
      this.loadFilms(viewer.userId, subprofileId),
      this.loadFilmmakerPagePath(viewer.userId, linkablePersona.handle),
    ]);
    return { films, filmmakerPagePath };
  }

  private async loadFilms(
    viewerId: string,
    subprofileId: string,
  ): Promise<CinemaFilmographyEntry[]> {
    const filmRows = await this.dataSource.query<PersonaFilmRow[]>(
      PERSONA_FILMS_SQL,
      [subprofileId, viewerId, CINEMA_LIMITS.personaFilmsMax],
    );
    const cardsById = await this.cardLoader.loadVisibleCardsByIds(
      viewerId,
      filmRows.map((row) => row.title_id),
    );
    const films: CinemaFilmographyEntry[] = [];
    for (const row of filmRows) {
      const title = cardsById.get(row.title_id);
      if (title === undefined) {
        continue;
      }
      films.push({ title, roles: this.sortRoles(row.roles) });
    }
    return films;
  }

  /** The filmmaker page path while that page would answer for this viewer. */
  private async loadFilmmakerPagePath(
    viewerId: string,
    handle: string,
  ): Promise<string | null> {
    const filmmakerRows = await this.dataSource.query<unknown[]>(
      FILMMAKER_PERSONA_SQL,
      [handle, CINEMA_FILMMAKER_PERSONA_KIND, viewerId],
    );
    return filmmakerRows.length === 0 ? null : `/cinema/filmmakers/${handle}`;
  }

  /** Roles in role vocabulary order, once each. */
  private sortRoles(roles: CinemaCreditRole[]): CinemaCreditRole[] {
    return CINEMA_CREDIT_ROLES.filter((role) => roles.includes(role));
  }
}
