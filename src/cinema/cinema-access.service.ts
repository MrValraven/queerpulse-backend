import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FeatureGrantLedger } from '../feature-access-grants/feature-grant-ledger';
import { ModAuditService } from '../moderation/mod-audit.service';
import { User } from '../users/entities/user.entity';
import { CinemaAccessGrantResponse } from './cinema-access-response';
import { CINEMA_ACCESS } from './cinema-access.feature';
import { CinemaAccessGrant } from './entities/cinema-access-grant.entity';

/**
 * Cinema v1 access grants, a facade over `FeatureGrantLedger` (see
 * `src/feature-access-grants`). A grant clears the member's waiting access
 * request in the grant transaction, and a new grant tells the member through
 * `cinema.access.granted` once the transaction has committed. An unknown
 * member reads 404 `cinema_member_not_found`.
 */
@Injectable()
export class CinemaAccessService {
  private readonly ledger: FeatureGrantLedger;

  constructor(
    @InjectRepository(CinemaAccessGrant)
    grants: Repository<CinemaAccessGrant>,
    @InjectRepository(User) users: Repository<User>,
    modAudit: ModAuditService,
    eventEmitter: EventEmitter2,
  ) {
    this.ledger = new FeatureGrantLedger(CINEMA_ACCESS, {
      grants,
      users,
      modAudit,
      eventEmitter,
    });
  }

  hasAccess(userId: string): Promise<boolean> {
    return this.ledger.hasAccess(userId);
  }

  getGrant(memberId: string): Promise<CinemaAccessGrantResponse | null> {
    return this.ledger.getGrant(memberId);
  }

  grant(actorId: string, memberId: string): Promise<CinemaAccessGrantResponse> {
    return this.ledger.grant(actorId, memberId);
  }

  revoke(actorId: string, memberId: string): Promise<void> {
    return this.ledger.revoke(actorId, memberId);
  }
}
