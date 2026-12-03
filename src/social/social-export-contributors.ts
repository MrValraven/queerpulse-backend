import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { IdentityBlock } from '../identities/entities/identity-block.entity';
import { Block } from './entities/block.entity';
import { HiddenFromMember } from './entities/hidden-from.entity';
import { Mute } from './entities/mute.entity';

/**
 * `connections` -> `mutes`: the members this member muted. Read by the muter
 * column alone, so a mute somebody else placed on this member stays in that
 * person's archive.
 */
@ExportContributor({ covers: [Mute] })
export class MutesExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'mutes';

  constructor(
    @InjectRepository(Mute)
    private readonly mutes: Repository<Mute>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.mutes.find({
      where: { muterId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((mute) => ({
      id: mute.id,
      mutedUserId: mute.mutedId,
      createdAt: mute.createdAt.toISOString(),
    }));
  }
}

/**
 * `connections` -> `hiddenMembers`: the members this member hid their
 * profile from. Read by the owner column alone, so a hide somebody else placed
 * on this member stays in that person's archive and never tells this member
 * who hid from them.
 */
@ExportContributor({ covers: [HiddenFromMember] })
export class HiddenMembersExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'hiddenMembers';

  constructor(
    @InjectRepository(HiddenFromMember)
    private readonly hiddenFromMembers: Repository<HiddenFromMember>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.hiddenFromMembers.find({
      where: { ownerId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((hidden) => ({
      id: hidden.id,
      hiddenFromUserId: hidden.hiddenFromUserId,
      createdAt: hidden.createdAt.toISOString(),
    }));
  }
}

/**
 * `connections` -> `blocks`: the blocks the member placed. Two tables hold
 * them: `blocks` for another member (`type: 'member'`) and `identity_blocks`
 * for a business, persona or company (`type: 'identity'`). Both are read by
 * the blocker column alone, so a block somebody else placed on this member
 * stays in that person's archive. The two lists merge into one `createdAt`
 * ASC list.
 */
@ExportContributor({ covers: [Block, IdentityBlock] })
export class BlocksExportContributor implements DataExportContribution {
  readonly category = 'connections';
  readonly archiveKey = 'blocks';

  constructor(
    @InjectRepository(Block)
    private readonly blocks: Repository<Block>,
    @InjectRepository(IdentityBlock)
    private readonly identityBlocks: Repository<IdentityBlock>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [memberBlocks, identityBlocks] = await Promise.all([
      this.blocks.find({
        where: { blockerId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.identityBlocks.find({
        where: { blockerUserId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    const merged = [
      // PRD-423: a block placed from inside a matched Go together chat
      // exports as the Blocked list shows it, naming nobody: the member only
      // ever knew that person by first name, so no user id rides along.
      ...memberBlocks.map((block) => ({
        type: 'member' as const,
        id: block.id,
        ...(block.matchedConversationId
          ? { isMatchedChatBlock: true as const }
          : { blockedUserId: block.blockedId }),
        reason: block.reason,
        createdAt: block.createdAt,
      })),
      // A block carried across a persona going unlinked (ENG-447) exports
      // as the member's Blocked list shows it: the retired identity's id and
      // the named persona's name.
      ...identityBlocks.map((block) => ({
        type: 'identity' as const,
        id: block.id,
        identityId: block.identityId ?? block.retiredIdentityId,
        ...(block.blockedNameSnapshot
          ? { blockedName: block.blockedNameSnapshot }
          : {}),
        createdAt: block.createdAt,
      })),
    ];
    return merged
      .sort(
        (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
      )
      .map((block) => ({ ...block, createdAt: block.createdAt.toISOString() }));
  }
}
