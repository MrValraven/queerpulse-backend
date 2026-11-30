import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import {
  AdminCinemaTitle,
  AdminCinemaTitleReader,
} from './admin-cinema-title-reader.service';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  cinemaError,
} from './cinema.constants';
import {
  CINEMA_CREDITS_VISIBLE,
  type CinemaCreditsVisibleEvent,
} from './cinema.events';
import { writeCinemaAudit } from './cinema-audit';
import { claimCreditNoticesWithin } from './cinema-credit-notices';
import { rewriteCreditPositionsWithin } from './cinema-credit-positions';
import { assertLinkablePersona } from './cinema-persona-checks';
import {
  CinemaCreditDto,
  CinemaCreditOrderDto,
  ReplaceCinemaContentNotesDto,
  UpdateCinemaCreditDto,
} from './dto/admin-cinema-credit.dto';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';

/**
 * Staff writes on a film's credits and content notes. Every write locks the
 * title row first, so concurrent adds and reorders serialise, writes its
 * `mod_audit_logs` row in the same transaction and answers the title in the
 * shape the editor shows.
 *
 * Staff never write a credit's identity tags (only the credited persona's
 * owners do). Pointing a credit at another persona, or at none, clears the
 * tags and the credit notice stamp, because the tags were declared by the
 * previous persona's owners. Audit details never hold identity tags.
 */
@Injectable()
export class AdminCinemaCreditsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly reader: AdminCinemaTitleReader,
    private readonly modAudit: ModAuditService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async addCredit(
    actorId: string,
    titleId: string,
    dto: CinemaCreditDto,
  ): Promise<AdminCinemaTitle> {
    const personaId = dto.personaId ?? null;
    const claimedCreditIds = await this.dataSource.transaction(
      async (manager) => {
        await this.reader.loadTitleForUpdate(manager, titleId);
        const creditCount = await manager.count(CinemaTitleCredit, {
          where: { titleId },
        });
        if (creditCount >= CINEMA_LIMITS.creditsMax) {
          throw cinemaError('cinema_credit_limit');
        }
        if (personaId !== null) {
          await assertLinkablePersona(manager, personaId);
        }
        const credit = await manager.save(
          CinemaTitleCredit,
          manager.create(CinemaTitleCredit, {
            titleId,
            role: dto.role,
            displayName: dto.displayName,
            personaId,
            position: creditCount,
            identityTags: [],
            ownersNotifiedAt: null,
          }),
        );
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.creditAdded,
          subjectId: titleId,
          detail: `role=${dto.role} credit=${credit.id}`,
        });
        return personaId === null
          ? []
          : claimCreditNoticesWithin(manager, { creditId: credit.id });
      },
    );
    this.emitCreditsVisible(claimedCreditIds);
    return this.reader.getTitle(titleId);
  }

  async updateCredit(
    actorId: string,
    creditId: string,
    dto: UpdateCinemaCreditDto,
  ): Promise<AdminCinemaTitle> {
    const titleId = await this.titleIdOfCredit(creditId);
    const claimedCreditIds = await this.dataSource.transaction(
      async (manager) => {
        await this.reader.loadTitleForUpdate(manager, titleId);
        const credit = await manager.findOne(CinemaTitleCredit, {
          where: { id: creditId, titleId },
        });
        if (!credit) {
          throw cinemaError('cinema_credit_not_found');
        }
        const changedFields: string[] = [];
        if (dto.role !== undefined && dto.role !== credit.role) {
          credit.role = dto.role;
          changedFields.push('role');
        }
        if (
          dto.displayName !== undefined &&
          dto.displayName !== credit.displayName
        ) {
          credit.displayName = dto.displayName;
          changedFields.push('displayName');
        }
        let isPersonaLinked = false;
        if (dto.personaId !== undefined && dto.personaId !== credit.personaId) {
          if (dto.personaId !== null) {
            await assertLinkablePersona(manager, dto.personaId);
            isPersonaLinked = true;
          }
          credit.personaId = dto.personaId;
          credit.identityTags = [];
          credit.ownersNotifiedAt = null;
          changedFields.push('personaId');
        }
        if (changedFields.length === 0) {
          return [];
        }
        await manager.save(CinemaTitleCredit, credit);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.creditUpdated,
          subjectId: titleId,
          detail: `fields=${changedFields.join(',')} credit=${creditId}`,
        });
        return isPersonaLinked
          ? claimCreditNoticesWithin(manager, { creditId })
          : [];
      },
    );
    this.emitCreditsVisible(claimedCreditIds);
    return this.reader.getTitle(titleId);
  }

  async removeCredit(
    actorId: string,
    creditId: string,
  ): Promise<AdminCinemaTitle> {
    const titleId = await this.titleIdOfCredit(creditId);
    await this.dataSource.transaction(async (manager) => {
      await this.reader.loadTitleForUpdate(manager, titleId);
      const credit = await manager.findOne(CinemaTitleCredit, {
        where: { id: creditId, titleId },
      });
      if (!credit) {
        throw cinemaError('cinema_credit_not_found');
      }
      await manager.delete(CinemaTitleCredit, { id: creditId });
      const remainingCredits = await manager.find(CinemaTitleCredit, {
        where: { titleId },
        order: { position: 'ASC' },
      });
      if (remainingCredits.length > 0) {
        await rewriteCreditPositionsWithin(
          manager,
          titleId,
          remainingCredits.map((remaining) => remaining.id),
        );
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.creditRemoved,
        subjectId: titleId,
        detail: `role=${credit.role} credit=${creditId}`,
      });
    });
    return this.reader.getTitle(titleId);
  }

  async reorderCredits(
    actorId: string,
    titleId: string,
    dto: CinemaCreditOrderDto,
  ): Promise<AdminCinemaTitle> {
    await this.dataSource.transaction(async (manager) => {
      await this.reader.loadTitleForUpdate(manager, titleId);
      const storedCredits = await manager.find(CinemaTitleCredit, {
        where: { titleId },
      });
      const storedCreditIds = new Set(storedCredits.map((credit) => credit.id));
      const requestedCreditIds = new Set(dto.creditIds);
      const isEveryCreditListedOnce =
        dto.creditIds.length === storedCredits.length &&
        requestedCreditIds.size === storedCredits.length &&
        dto.creditIds.every((creditId) => storedCreditIds.has(creditId));
      if (!isEveryCreditListedOnce) {
        throw cinemaError('cinema_credit_order_mismatch');
      }
      if (dto.creditIds.length > 0) {
        await rewriteCreditPositionsWithin(manager, titleId, dto.creditIds);
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.creditsReordered,
        subjectId: titleId,
        detail: `count=${dto.creditIds.length}`,
      });
    });
    return this.reader.getTitle(titleId);
  }

  async replaceContentNotes(
    actorId: string,
    titleId: string,
    dto: ReplaceCinemaContentNotesDto,
  ): Promise<AdminCinemaTitle> {
    await this.dataSource.transaction(async (manager) => {
      await this.reader.loadTitleForUpdate(manager, titleId);
      if (dto.notes.length > CINEMA_LIMITS.contentNotesMax) {
        throw cinemaError('cinema_content_note_limit');
      }
      await manager.delete(CinemaContentNote, { titleId });
      if (dto.notes.length > 0) {
        await manager.insert(
          CinemaContentNote,
          dto.notes.map((note, position) => ({
            titleId,
            topic: note.topic,
            detail: note.detail ? note.detail : null,
            startSeconds: note.startSeconds ?? null,
            endSeconds: note.endSeconds ?? null,
            position,
          })),
        );
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.contentNotesReplaced,
        subjectId: titleId,
        detail: `count=${dto.notes.length}`,
      });
    });
    return this.reader.getTitle(titleId);
  }

  /** The title a credit sits on, read before the title lock is taken. */
  private async titleIdOfCredit(creditId: string): Promise<string> {
    const credit = await this.dataSource.manager.findOne(CinemaTitleCredit, {
      where: { id: creditId },
      select: { id: true, titleId: true },
    });
    if (!credit) {
      throw cinemaError('cinema_credit_not_found');
    }
    return credit.titleId;
  }

  private emitCreditsVisible(creditIds: string[]): void {
    if (creditIds.length === 0) {
      return;
    }
    const event: CinemaCreditsVisibleEvent = { creditIds };
    this.eventEmitter.emit(CINEMA_CREDITS_VISIBLE, event);
  }
}
