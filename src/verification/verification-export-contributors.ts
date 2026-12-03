import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { MemberVerification } from './entities/member-verification.entity';
import { VerificationEvent } from './entities/verification-event.entity';
import { VerificationRequest } from './entities/verification-request.entity';

/**
 * `profile` -> `verification`: the member's verification levels, the
 * verification requests they filed, and each change to their level. A
 * request travels with the fields `toVerificationRequestDTO` already shows
 * the member, the reviewer's decision reason included. A level change
 * (`verification_events`) travels as what changed and when, with the type of
 * the request behind it; its reason, its signals and the acting staff member
 * stay out, as do the evidence reference and the provider reference.
 */
@ExportContributor({
  covers: [MemberVerification, VerificationRequest, VerificationEvent],
})
export class VerificationExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'verification';

  constructor(
    @InjectRepository(MemberVerification)
    private readonly memberVerifications: Repository<MemberVerification>,
    @InjectRepository(VerificationRequest)
    private readonly verificationRequests: Repository<VerificationRequest>,
    @InjectRepository(VerificationEvent)
    private readonly verificationEvents: Repository<VerificationEvent>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [levels, requests, events] = await Promise.all([
      this.memberVerifications.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.verificationRequests.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.verificationEvents.find({
        select: {
          id: true,
          requestId: true,
          action: true,
          fromLevel: true,
          toLevel: true,
          createdAt: true,
        },
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    const requestTypeById = new Map(
      requests.map((request) => [request.id, request.type]),
    );
    return [
      ...levels.map((verification) => ({
        type: 'level' as const,
        id: verification.id,
        verificationType: verification.type,
        level: verification.level,
        method: verification.method,
        provider: verification.provider,
        grantedBy: verification.grantedBy,
        verifiedAt: isoOrNull(verification.verifiedAt),
        createdAt: verification.createdAt.toISOString(),
        updatedAt: verification.updatedAt.toISOString(),
      })),
      ...requests.map((request) => ({
        type: 'request' as const,
        id: request.id,
        verificationType: request.type,
        requestedLevel: request.requestedLevel,
        status: request.status,
        context: request.context,
        decisionReason: request.decisionReason,
        isAppeal: request.isAppeal,
        createdAt: request.createdAt.toISOString(),
        updatedAt: request.updatedAt.toISOString(),
      })),
      ...events.map((event) => ({
        type: 'levelChange' as const,
        id: event.id,
        action: event.action,
        fromLevel: event.fromLevel,
        level: event.toLevel,
        verificationType: event.requestId
          ? (requestTypeById.get(event.requestId) ?? null)
          : null,
        createdAt: event.createdAt.toISOString(),
      })),
    ];
  }
}
