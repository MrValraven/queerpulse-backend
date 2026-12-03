import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { LandlordIntroRequest } from './entities/landlord-intro-request.entity';
import { LandlordRecommendation } from './entities/landlord-recommendation.entity';
import { Landlord } from './entities/landlord.entity';

/**
 * `housing` -> `landlords`: the introductions to a landlord the member asked
 * for (with the name, note and contact email they gave, and the reason staff
 * sent them with the decision) and the landlords they submitted to the
 * directory.
 */
@ExportContributor({ covers: [LandlordIntroRequest, Landlord] })
export class LandlordsExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'landlords';

  constructor(
    @InjectRepository(LandlordIntroRequest)
    private readonly introRequests: Repository<LandlordIntroRequest>,
    @InjectRepository(Landlord)
    private readonly landlords: Repository<Landlord>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [introRequests, submitted] = await Promise.all([
      this.introRequests.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.landlords.find({
        where: { submittedByUserId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...introRequests.map((request) => ({
        type: 'introRequest' as const,
        id: request.id,
        landlordId: request.landlordId,
        name: request.name,
        note: request.note,
        contactEmail: request.contactEmail,
        status: request.status,
        decisionReason: request.decisionReason,
        createdAt: request.createdAt.toISOString(),
        decidedAt: isoOrNull(request.decidedAt),
      })),
      ...submitted.map((landlord) => ({
        type: 'submission' as const,
        id: landlord.id,
        slug: landlord.slug,
        status: landlord.status,
        createdAt: landlord.createdAt.toISOString(),
      })),
    ];
  }
}

/**
 * `reviews` -> `landlordRecommendations`: the landlord recommendations the
 * member wrote. The landlord's published reply travels with each one, as a
 * listing owner's reply does in `reviews`: it answers this member and is
 * already public.
 */
@ExportContributor({ covers: [LandlordRecommendation] })
export class LandlordRecommendationsExportContributor implements DataExportContribution {
  readonly category = 'reviews';
  readonly archiveKey = 'landlordRecommendations';

  constructor(
    @InjectRepository(LandlordRecommendation)
    private readonly recommendations: Repository<LandlordRecommendation>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.recommendations.find({
      where: { authorUserId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((recommendation) => ({
      id: recommendation.id,
      landlordId: recommendation.landlordId,
      stars: recommendation.stars,
      text: recommendation.text,
      tenancyStartedOn: recommendation.tenancyStartedOn,
      tenancyEndedOn: recommendation.tenancyEndedOn,
      attestedAt: isoOrNull(recommendation.attestedAt),
      landlordReplyText: recommendation.landlordReplyText,
      landlordReplyPublishedAt: isoOrNull(
        recommendation.landlordReplyPublishedAt,
      ),
      createdAt: recommendation.createdAt.toISOString(),
    }));
  }
}
