import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { TopicFollow } from '../topics/entities/topic-follow.entity';
import { FeedSourceMute } from './entities/feed-source-mute.entity';

/**
 * `communities` -> `feedPreferences`: the communities and threads the member
 * turned down in their feed, and the topics they follow.
 */
@ExportContributor({ covers: [FeedSourceMute, TopicFollow] })
export class FeedPreferencesExportContributor implements DataExportContribution {
  readonly category = 'communities';
  readonly archiveKey = 'feedPreferences';

  constructor(
    @InjectRepository(FeedSourceMute)
    private readonly feedSourceMutes: Repository<FeedSourceMute>,
    @InjectRepository(TopicFollow)
    private readonly topicFollows: Repository<TopicFollow>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [mutes, follows] = await Promise.all([
      this.feedSourceMutes.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.topicFollows.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...mutes.map((mute) => ({
        type: 'mute' as const,
        id: mute.id,
        sourceKind: mute.sourceKind,
        sourceId: mute.sourceId,
        createdAt: mute.createdAt.toISOString(),
      })),
      ...follows.map((follow) => ({
        type: 'topicFollow' as const,
        id: follow.id,
        topicSlug: follow.topicSlug,
        createdAt: follow.createdAt.toISOString(),
      })),
    ];
  }
}
