import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { DataSource, Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { writeCinemaAudit } from './cinema-audit';
import { rewriteCreditPositionsWithin } from './cinema-credit-positions';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaPersonaRef,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
} from './cinema-response';
import { isCinemaTitleVisible } from './cinema-visibility';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_IDENTITY_TAGS,
  cinemaError,
  type CinemaCreditRole,
  type CinemaIdentityTag,
} from './cinema.constants';
import type { SetCinemaIdentityTagsDto } from './dto/cinema-credit-owner.dto';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';

/** Contract section 3.4. */
export interface CinemaMyCredit {
  id: string;
  role: CinemaCreditRole;
  displayName: string;
  persona: CinemaPersonaRef;
  identityTags: CinemaIdentityTag[];
  title: { id: string; slug: string; title: string; isVisible: boolean };
}

/** A ceiling on one owner's credit list. */
export const CINEMA_MY_CREDITS_LIMIT = 500;

/**
 * The credits on personas the caller runs. `$1` the caller, `$2` one credit id
 * or null for all. The persona join carries no listenable rule on purpose: an
 * owner sees their own persona whatever its state, so they can still remove a
 * credit on a persona that stopped being public.
 */
export const CINEMA_MY_CREDITS_SQL = `SELECT "credit"."id" AS "credit_id",
       "credit"."role" AS "role",
       "credit"."display_name" AS "credit_display_name",
       "credit"."identity_tags" AS "identity_tags",
       "title"."id" AS "title_id",
       "title"."slug" AS "title_slug",
       "title"."title" AS "title_name",
       "title"."status"::text AS "title_status",
       "title"."published_at" AS "title_published_at",
       "title"."removed_at" AS "title_removed_at",
       ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "cinema_title_credits" "credit"
 INNER JOIN "subprofile_members" "owner_member"
         ON "owner_member"."subprofile_id" = "credit"."persona_id"
        AND "owner_member"."user_id" = $1
 INNER JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
 INNER JOIN "cinema_titles" "title" ON "title"."id" = "credit"."title_id"
 WHERE ($2::uuid IS NULL OR "credit"."id" = $2::uuid)
 ORDER BY "title"."title" ASC, "credit"."position" ASC
 LIMIT ${CINEMA_MY_CREDITS_LIMIT}`;

/** `$1` a persona, `$2` the caller: one row when the caller runs the persona. */
export const CINEMA_CREDIT_OWNER_SQL = `SELECT 1 AS "is_owner"
  FROM "subprofile_members" "owner_member"
 WHERE "owner_member"."subprofile_id" = $1
   AND "owner_member"."user_id" = $2`;

/** `$1` a title: its credit ids in position order, for the recompaction. */
export const CINEMA_TITLE_CREDIT_IDS_SQL = `SELECT "credit"."id" AS "id"
  FROM "cinema_title_credits" "credit"
 WHERE "credit"."title_id" = $1
 ORDER BY "credit"."position" ASC`;

/** `$1` a title. Takes the same row lock the staff credit writes take, so an
 *  owner removal and a staff reorder never interleave. */
export const CINEMA_LOCK_TITLE_SQL = `SELECT "title"."id" FROM "cinema_titles" "title" WHERE "title"."id" = $1 FOR UPDATE`;

interface MyCreditRow extends CinemaPersonaRow {
  credit_id: string;
  role: CinemaCreditRole;
  credit_display_name: string;
  identity_tags: CinemaIdentityTag[] | null;
  title_id: string;
  title_slug: string;
  title_name: string;
  title_status: string;
  title_published_at: Date | null;
  title_removed_at: Date | null;
}

function toMyCredit(row: MyCreditRow): CinemaMyCredit {
  return {
    id: row.credit_id,
    role: row.role,
    displayName: row.credit_display_name,
    persona: toCinemaPersonaRef(row),
    identityTags: row.identity_tags ?? [],
    title: {
      id: row.title_id,
      slug: row.title_slug,
      title: row.title_name,
      isVisible: isCinemaTitleVisible({
        status: row.title_status,
        publishedAt: row.title_published_at,
        removedAt: row.title_removed_at,
      }),
    },
  };
}

/**
 * The owners of a credited persona read their credits, declare their own
 * identity tags and remove a credit. No Cinema grant is needed (contract
 * 4.4): the check is a `subprofile_members` row for the credit's persona.
 *
 * Identity tags are sensitive and self-declared: a tag change writes no audit
 * row and no log line, and nothing here logs a tag.
 */
@Injectable()
export class CinemaCreditsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CinemaTitleCredit)
    private readonly credits: Repository<CinemaTitleCredit>,
    private readonly modAudit: ModAuditService,
  ) {}

  async listMine(userId: string): Promise<CinemaMyCredit[]> {
    const rows: MyCreditRow[] = await this.dataSource.query(
      CINEMA_MY_CREDITS_SQL,
      [userId, null],
    );
    return rows.map(toMyCredit);
  }

  /**
   * Stores the list in vocabulary order (`[]` clears it) and returns the
   * credit. 404 `cinema_credit_not_found` for an unknown id, 403
   * `cinema_not_credit_owner` for a credit with no persona or a caller who
   * does not run it.
   */
  async setIdentityTags(
    userId: string,
    creditId: string,
    dto: SetCinemaIdentityTagsDto,
  ): Promise<CinemaMyCredit> {
    const credit = await this.findCredit(creditId);
    await this.assertOwner(this.dataSource, credit, userId);
    const orderedTags = CINEMA_IDENTITY_TAGS.filter((tag) =>
      dto.identityTags.includes(tag),
    );
    // An UPDATE keeps a credit removed since the lookup from coming back
    // through a save.
    const updateResult = await this.credits.update(
      { id: credit.id },
      { identityTags: orderedTags },
    );
    if (!updateResult.affected) {
      throw cinemaError('cinema_credit_not_found');
    }
    const rows: MyCreditRow[] = await this.dataSource.query(
      CINEMA_MY_CREDITS_SQL,
      [userId, credit.id],
    );
    const row = rows.at(0);
    if (!row) {
      throw cinemaError('cinema_credit_not_found');
    }
    return toMyCredit(row);
  }

  /**
   * Deletes the credit, recompacts the other credits of the film and writes
   * `cinema_credit_removed_by_owner` in one transaction. The audit row names
   * the title and the acting owner; no tag is read into it.
   */
  async removeMine(userId: string, creditId: string): Promise<void> {
    const credit = await this.findCredit(creditId);
    await this.assertOwner(this.dataSource, credit, userId);
    await this.dataSource.transaction(async (manager) => {
      await manager.query(CINEMA_LOCK_TITLE_SQL, [credit.titleId]);
      const lockedCredit = await manager.findOne(CinemaTitleCredit, {
        where: { id: credit.id },
      });
      if (!lockedCredit) {
        throw cinemaError('cinema_credit_not_found');
      }
      await this.assertOwner(manager, lockedCredit, userId);
      await manager.delete(CinemaTitleCredit, { id: lockedCredit.id });
      const remainingRows: { id: string }[] = await manager.query(
        CINEMA_TITLE_CREDIT_IDS_SQL,
        [lockedCredit.titleId],
      );
      if (remainingRows.length > 0) {
        await rewriteCreditPositionsWithin(
          manager,
          lockedCredit.titleId,
          remainingRows.map((row) => row.id),
        );
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId: userId,
        action: CINEMA_AUDIT_ACTIONS.creditRemovedByOwner,
        subjectId: lockedCredit.titleId,
      });
    });
  }

  private async findCredit(creditId: string): Promise<CinemaTitleCredit> {
    const credit = isUUID(creditId)
      ? await this.credits.findOne({ where: { id: creditId } })
      : null;
    if (!credit) {
      throw cinemaError('cinema_credit_not_found');
    }
    return credit;
  }

  private async assertOwner(
    runner: { query: DataSource['query'] },
    credit: CinemaTitleCredit,
    userId: string,
  ): Promise<void> {
    if (!credit.personaId) {
      throw cinemaError('cinema_not_credit_owner');
    }
    const ownerRows: unknown[] = await runner.query(CINEMA_CREDIT_OWNER_SQL, [
      credit.personaId,
      userId,
    ]);
    if (ownerRows.length === 0) {
      throw cinemaError('cinema_not_credit_owner');
    }
  }
}
