import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { User } from '../users/entities/user.entity';
import { FeatureAccess, FeatureAccessGrantRow } from './feature-access';

/** A member's feature grant on the wire (contracts `StudioAccessGrant`, `CinemaAccessGrant`). */
export interface FeatureAccessGrantResponse {
  userId: string;
  grantedAt: string;
  grantedBy: { id: string; displayName: string } | null;
}

export interface FeatureGrantLedgerDependencies {
  grants: Pick<
    Repository<FeatureAccessGrantRow>,
    'exists' | 'findOne' | 'manager'
  >;
  users: Pick<Repository<User>, 'exists'>;
  modAudit: Pick<ModAuditService, 'writeAuditLog' | 'nameForUserId'>;
  eventEmitter: Pick<EventEmitter2, 'emit'>;
}

/**
 * A feature's grants. One row per member; the row is the grant. Grant and
 * revoke are idempotent, and each writes its `mod_audit_logs` row in the same
 * transaction as the change it records, only when something changed.
 *
 * A grant clears the member's waiting access request in the grant
 * transaction, from the waiting list and the member drawer alike, and a new
 * grant emits the feature's granted event once the transaction has committed.
 */
export class FeatureGrantLedger {
  constructor(
    private readonly featureAccess: FeatureAccess,
    private readonly dependencies: FeatureGrantLedgerDependencies,
  ) {}

  hasAccess(userId: string): Promise<boolean> {
    return this.dependencies.grants.exists({ where: { userId } });
  }

  async getGrant(memberId: string): Promise<FeatureAccessGrantResponse | null> {
    await this.assertMemberExists(memberId);
    const grant = await this.dependencies.grants.findOne({
      where: { userId: memberId },
    });
    return grant ? this.toResponse(grant) : null;
  }

  async grant(
    actorId: string,
    memberId: string,
  ): Promise<FeatureAccessGrantResponse> {
    await this.assertMemberExists(memberId);
    const { spec, sql } = this.featureAccess;
    const { grants, modAudit, eventEmitter } = this.dependencies;
    const isNewGrant = await grants.manager.transaction(async (manager) => {
      const insertResult = await manager
        .createQueryBuilder()
        .insert()
        .into(spec.grantEntity)
        .values({ userId: memberId, grantedById: actorId })
        .orIgnore()
        .returning(['id'])
        .execute();
      const isInserted = (insertResult.raw as unknown[]).length > 0;
      if (isInserted) {
        await modAudit.writeAuditLog(
          null,
          actorId,
          spec.auditActions.granted,
          undefined,
          undefined,
          undefined,
          manager,
          memberId,
        );
      }
      // Whether or not the grant is new, the member stops waiting.
      await manager.query(sql.requestDeleteByMember, [memberId]);
      return isInserted;
    });
    if (isNewGrant) {
      // Both features' granted events carry `{ userId }`.
      eventEmitter.emit(spec.grantedEvent, { userId: memberId });
    }
    const grant = await grants.findOne({ where: { userId: memberId } });
    if (!grant) {
      throw spec.memberNotFound();
    }
    return this.toResponse(grant);
  }

  async revoke(actorId: string, memberId: string): Promise<void> {
    await this.assertMemberExists(memberId);
    const { spec } = this.featureAccess;
    const { grants, modAudit } = this.dependencies;
    await grants.manager.transaction(async (manager) => {
      const deleteResult = await manager.delete(spec.grantEntity, {
        userId: memberId,
      });
      if ((deleteResult.affected ?? 0) > 0) {
        await modAudit.writeAuditLog(
          null,
          actorId,
          spec.auditActions.revoked,
          undefined,
          undefined,
          undefined,
          manager,
          memberId,
        );
      }
    });
  }

  /** Names the granting staff member; null once that account is gone. */
  async toResponse(
    grant: FeatureAccessGrantRow,
  ): Promise<FeatureAccessGrantResponse> {
    return {
      userId: grant.userId,
      grantedAt: grant.createdAt.toISOString(),
      grantedBy: grant.grantedById
        ? {
            id: grant.grantedById,
            displayName: await this.dependencies.modAudit.nameForUserId(
              grant.grantedById,
            ),
          }
        : null,
    };
  }

  private async assertMemberExists(memberId: string): Promise<void> {
    const doesMemberExist = await this.dependencies.users.exists({
      where: { id: memberId },
    });
    if (!doesMemberExist) {
      throw this.featureAccess.spec.memberNotFound();
    }
  }
}
