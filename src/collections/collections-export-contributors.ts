import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { CollectionItem } from './entities/collection-item.entity';
import { Collection } from './entities/collection.entity';

/**
 * `saved` -> `collections`: the collections the member made, each with the
 * things they put in it.
 */
@ExportContributor({ covers: [Collection, CollectionItem] })
export class CollectionsExportContributor implements DataExportContribution {
  readonly category = 'saved';
  readonly archiveKey = 'collections';

  constructor(
    @InjectRepository(Collection)
    private readonly collections: Repository<Collection>,
    @InjectRepository(CollectionItem)
    private readonly collectionItems: Repository<CollectionItem>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const collections = await this.collections.find({
      where: { ownerId: userId },
      order: { createdAt: 'ASC' },
    });
    const collectionIds = collections.map((collection) => collection.id);
    const items = collectionIds.length
      ? await this.collectionItems.find({
          where: { collectionId: In(collectionIds) },
          order: { createdAt: 'ASC' },
        })
      : [];
    return collections.map((collection) => ({
      id: collection.id,
      name: collection.name,
      emoji: collection.emoji,
      cover: collection.cover,
      items: items
        .filter((item) => item.collectionId === collection.id)
        .map((item) => ({
          subjectKind: item.subjectKind,
          subjectId: item.subjectId,
          addedAt: item.createdAt.toISOString(),
        })),
      createdAt: collection.createdAt.toISOString(),
      updatedAt: collection.updatedAt.toISOString(),
    }));
  }
}
