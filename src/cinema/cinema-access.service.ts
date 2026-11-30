import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { User } from '../users/entities/user.entity';
import { CinemaAccessGrantResponse } from './cinema-access-response';
import { CINEMA_AUDIT_ACTIONS, cinemaError } from './cinema.constants';
import {
  CINEMA_ACCESS_GRANTED,
  CinemaAccessGrantedEvent,
} from './cinema.events';
import { CinemaAccessGrant } from './entities/cinema-access-grant.entity';

/**
 * Cinema v1 access grants, copied from `StudioAccessService`. One row per
 * member; the row is the grant. Grant and revoke are idempotent, and each
 * writes its `mod_audit_logs` row in the same transaction as the change it
 * records, only when something changed. A grant clears the member's waiting
 * access request in the grant transaction, and a new grant tells the member
 * through `cinema.access.granted` once the transaction has committed.
 */
@Injectable()
export class CinemaAccessService {
  constructor(
    @InjectRepository(CinemaAccessGrant)
    private readonly grants: Repository<CinemaAccessGrant>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly modAudit: ModAuditService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  hasAccess(userId: string): Promise<boolean> {
    return this.grants.exists({ where: { userId } });
  }

  async getGrant(memberId: string): Promise<CinemaAccessGrantResponse | null> {
    await this.assertMemberExists(memberId);
    const grant = await this.grants.findOne({ where: { userId: memberId } });
    return grant ? this.toResponse(grant) : null;
  }

  async grant(
    actorId: string,
    memberId: string,
  ): Promise<CinemaAccessGrantResponse> {
    await this.assertMemberExists(memberId);
    const isNewGrant = await this.grants.manager.transaction(
      async (manager) => {
        const insertResult = await manager
          .createQueryBuilder()
          .insert()
          .into(CinemaAccessGrant)
          .values({ userId: memberId, grantedById: actorId })
          .orIgnore()
          .returning(['id'])
          .execute();
        const isInserted = (insertResult.raw as unknown[]).length > 0;
        if (isInserted) {
          await this.modAudit.writeAuditLog(
            null,
            actorId,
            CINEMA_AUDIT_ACTIONS.accessGranted,
            undefined,
            undefined,
            undefined,
            manager,
            memberId,
          );
        }
        // Whether or not the grant is new, the member stops waiting.
        await manager.query(
          'DELETE FROM "cinema_access_requests" WHERE "user_id" = $1',
          [memberId],
        );
        return isInserted;
      },
    );
    if (isNewGrant) {
      this.eventEmitter.emit(CINEMA_ACCESS_GRANTED, {
        userId: memberId,
      } satisfies CinemaAccessGrantedEvent);
    }
    const grant = await this.grants.findOne({ where: { userId: memberId } });
    if (!grant) {
      throw cinemaError('cinema_member_not_found');
    }
    return this.toResponse(grant);
  }

  async revoke(actorId: string, memberId: string): Promise<void> {
    await this.assertMemberExists(memberId);
    await this.grants.manager.transaction(async (manager) => {
      const deleteResult = await manager.delete(CinemaAccessGrant, {
        userId: memberId,
      });
      if ((deleteResult.affected ?? 0) > 0) {
        await this.modAudit.writeAuditLog(
          null,
          actorId,
          CINEMA_AUDIT_ACTIONS.accessRevoked,
          undefined,
          undefined,
          undefined,
          manager,
          memberId,
        );
      }
    });
  }

  private async assertMemberExists(memberId: string): Promise<void> {
    const doesMemberExist = await this.users.exists({
      where: { id: memberId },
    });
    if (!doesMemberExist) {
      throw cinemaError('cinema_member_not_found');
    }
  }

  private async toResponse(
    grant: CinemaAccessGrant,
  ): Promise<CinemaAccessGrantResponse> {
    return {
      userId: grant.userId,
      grantedAt: grant.createdAt.toISOString(),
      grantedBy: grant.grantedById
        ? {
            id: grant.grantedById,
            displayName: await this.modAudit.nameForUserId(grant.grantedById),
          }
        : null,
    };
  }
}
