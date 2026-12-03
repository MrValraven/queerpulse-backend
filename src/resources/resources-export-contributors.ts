import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { ResourceGuideRating } from './entities/resource-guide-rating.entity';
import { ResourceSuggestion } from './entities/resource-suggestion.entity';

/**
 * `reviews` -> `resourceFeedback`: how the member rated resource guides, and
 * the resources they suggested for the directory, with the reviewer's
 * decision note `toMyResourceSuggestionDTO` already shows them.
 */
@ExportContributor({ covers: [ResourceGuideRating, ResourceSuggestion] })
export class ResourceFeedbackExportContributor implements DataExportContribution {
  readonly category = 'reviews';
  readonly archiveKey = 'resourceFeedback';

  constructor(
    @InjectRepository(ResourceGuideRating)
    private readonly guideRatings: Repository<ResourceGuideRating>,
    @InjectRepository(ResourceSuggestion)
    private readonly resourceSuggestions: Repository<ResourceSuggestion>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [ratings, suggestions] = await Promise.all([
      this.guideRatings.find({
        where: { memberId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.resourceSuggestions.find({
        where: { memberId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...ratings.map((rating) => ({
        type: 'guideRating' as const,
        id: rating.id,
        contentKey: rating.contentKey,
        value: rating.value,
        createdAt: rating.createdAt.toISOString(),
        updatedAt: rating.updatedAt.toISOString(),
      })),
      ...suggestions.map((suggestion) => ({
        type: 'resourceSuggestion' as const,
        id: suggestion.id,
        resourceCategory: suggestion.category,
        name: suggestion.name,
        description: suggestion.description,
        phone: suggestion.phone,
        email: suggestion.email,
        website: suggestion.website,
        status: suggestion.status,
        createdListingId: suggestion.createdListingId,
        decisionNote: suggestion.decisionNote,
        createdAt: suggestion.createdAt.toISOString(),
        decidedAt: isoOrNull(suggestion.decidedAt),
      })),
    ];
  }
}
