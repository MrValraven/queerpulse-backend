import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  FeatureAccessGrantResponse,
  FeatureGrantLedger,
} from '../feature-access-grants/feature-grant-ledger';
import { ModAuditService } from '../moderation/mod-audit.service';
import { User } from '../users/entities/user.entity';
import { StudioAccessGrant } from './entities/studio-access-grant.entity';
import { STUDIO_ACCESS } from './studio-access.feature';

/** `StudioAccessGrant` on the wire (contract `StudioAccessGrant`). */
export type StudioAccessGrantResponse = FeatureAccessGrantResponse;

/**
 * Studio v1 access grants, a facade over `FeatureGrantLedger` (see
 * `src/feature-access-grants`). Studio landing v2 (contract 12.4): a grant
 * clears the member's waiting access request in the grant transaction, and a
 * new grant tells the member through `studio.access.granted` once the
 * transaction has committed. An unknown member reads 404 `studio_member_not_found`.
 */
@Injectable()
export class StudioAccessService {
  private readonly ledger: FeatureGrantLedger;

  constructor(
    @InjectRepository(StudioAccessGrant)
    grants: Repository<StudioAccessGrant>,
    @InjectRepository(User) users: Repository<User>,
    modAudit: ModAuditService,
    eventEmitter: EventEmitter2,
  ) {
    this.ledger = new FeatureGrantLedger(STUDIO_ACCESS, {
      grants,
      users,
      modAudit,
      eventEmitter,
    });
  }

  hasAccess(userId: string): Promise<boolean> {
    return this.ledger.hasAccess(userId);
  }

  getGrant(memberId: string): Promise<StudioAccessGrantResponse | null> {
    return this.ledger.getGrant(memberId);
  }

  grant(actorId: string, memberId: string): Promise<StudioAccessGrantResponse> {
    return this.ledger.grant(actorId, memberId);
  }

  revoke(actorId: string, memberId: string): Promise<void> {
    return this.ledger.revoke(actorId, memberId);
  }
}
