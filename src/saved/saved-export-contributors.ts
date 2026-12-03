import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { SavedItem } from './entities/saved-item.entity';
import { SavedListEntry } from './entities/saved-list-entry.entity';
import { SavedList } from './entities/saved-list.entity';

@ExportContributor({ covers: [SavedItem] })
export class SavedExportContributor implements DataExportContribution {
  readonly category = 'saved';
  readonly archiveKey = 'saved';

  constructor(
    @InjectRepository(SavedItem)
    private readonly savedItems: Repository<SavedItem>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.savedItems.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((savedItem) => ({
      id: savedItem.id,
      subjectType: savedItem.subjectType,
      subjectId: savedItem.subjectId,
      title: savedItem.title,
      href: savedItem.href,
      savedAt: savedItem.createdAt.toISOString(),
    }));
  }
}

/**
 * `saved` -> `savedLists`: the lists the member sorted their saved items
 * into, each with the saved item ids it holds (they match `saved`). A shared
 * list says it is shared; its share token is a credential and stays out.
 */
@ExportContributor({ covers: [SavedList, SavedListEntry] })
export class SavedListsExportContributor implements DataExportContribution {
  readonly category = 'saved';
  readonly archiveKey = 'savedLists';

  constructor(
    @InjectRepository(SavedList)
    private readonly savedLists: Repository<SavedList>,
    @InjectRepository(SavedListEntry)
    private readonly savedListEntries: Repository<SavedListEntry>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const lists = await this.savedLists.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    const listIds = lists.map((list) => list.id);
    const entries = listIds.length
      ? await this.savedListEntries.find({
          where: { listId: In(listIds) },
          order: { createdAt: 'ASC' },
        })
      : [];
    const savedItemIdsByList = new Map<string, string[]>();
    for (const entry of entries) {
      const savedItemIds = savedItemIdsByList.get(entry.listId) ?? [];
      savedItemIds.push(entry.savedItemId);
      savedItemIdsByList.set(entry.listId, savedItemIds);
    }
    return lists.map((list) => ({
      id: list.id,
      name: list.name,
      isDefault: list.isDefault,
      isShared: list.shareToken !== null,
      sharedAt: isoOrNull(list.sharedAt),
      savedItemIds: savedItemIdsByList.get(list.id) ?? [],
      createdAt: list.createdAt.toISOString(),
      updatedAt: list.updatedAt.toISOString(),
    }));
  }
}
