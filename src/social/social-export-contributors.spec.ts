import { Repository } from 'typeorm';
import { IdentityBlock } from '../identities/entities/identity-block.entity';
import { Block } from './entities/block.entity';
import {
  BlocksExportContributor,
  HiddenMembersExportContributor,
  MutesExportContributor,
} from './social-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('MutesExportContributor', () => {
  it('reads only the mutes the member placed', async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'mute-1',
        muterId: 'user-1',
        mutedId: 'other-1',
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
      },
    ]);
    const contributor = new MutesExportContributor(repositoryWith({ find }));

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { muterId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'mute-1',
        mutedUserId: 'other-1',
        createdAt: '2026-05-01T00:00:00.000Z',
      },
    ]);
  });
});

describe('HiddenMembersExportContributor', () => {
  it('reads only the hides the member placed', async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'hidden-1',
        ownerId: 'user-1',
        hiddenFromUserId: 'other-1',
        createdAt: new Date('2026-05-02T00:00:00.000Z'),
      },
    ]);
    const contributor = new HiddenMembersExportContributor(
      repositoryWith({ find }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { ownerId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'hidden-1',
        hiddenFromUserId: 'other-1',
        createdAt: '2026-05-02T00:00:00.000Z',
      },
    ]);
  });
});

describe('BlocksExportContributor', () => {
  it('reads only the blocks the member placed', async () => {
    const findMemberBlocks = jest.fn().mockResolvedValue([]);
    const findIdentityBlocks = jest.fn().mockResolvedValue([]);
    const contributor = new BlocksExportContributor(
      repositoryWith<Block>({ find: findMemberBlocks }),
      repositoryWith<IdentityBlock>({ find: findIdentityBlocks }),
    );

    await contributor.buildContribution('user-1');

    expect(findMemberBlocks).toHaveBeenCalledWith({
      where: { blockerId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(findIdentityBlocks).toHaveBeenCalledWith({
      where: { blockerUserId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
  });

  it('PRD-423: exports a matched chat block with no user id', async () => {
    const contributor = new BlocksExportContributor(
      repositoryWith<Block>({
        find: jest.fn().mockResolvedValue([
          {
            id: 'block-3',
            blockerId: 'user-1',
            blockedId: 'other-3',
            reason: null,
            matchedConversationId: 'chat-1',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ]),
      }),
      repositoryWith<IdentityBlock>({ find: jest.fn().mockResolvedValue([]) }),
    );

    const [block] = (await contributor.buildContribution('user-1')) as Array<
      Record<string, unknown>
    >;

    expect(block).not.toHaveProperty('blockedUserId');
    expect(block!.isMatchedChatBlock).toBe(true);
  });

  it('merges member and identity blocks into one createdAt ASC list', async () => {
    const contributor = new BlocksExportContributor(
      repositoryWith<Block>({
        find: jest.fn().mockResolvedValue([
          {
            id: 'block-1',
            blockerId: 'user-1',
            blockedId: 'other-1',
            reason: null,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          {
            id: 'block-2',
            blockerId: 'user-1',
            blockedId: 'other-2',
            reason: 'harassment',
            createdAt: new Date('2026-03-01T00:00:00.000Z'),
          },
        ]),
      }),
      repositoryWith<IdentityBlock>({
        find: jest.fn().mockResolvedValue([
          {
            id: 'identity-block-1',
            blockerUserId: 'user-1',
            identityId: 'identity-1',
            createdAt: new Date('2026-02-01T00:00:00.000Z'),
          },
        ]),
      }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      {
        type: 'member',
        id: 'block-1',
        blockedUserId: 'other-1',
        reason: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        type: 'identity',
        id: 'identity-block-1',
        identityId: 'identity-1',
        createdAt: '2026-02-01T00:00:00.000Z',
      },
      {
        type: 'member',
        id: 'block-2',
        blockedUserId: 'other-2',
        reason: 'harassment',
        createdAt: '2026-03-01T00:00:00.000Z',
      },
    ]);
  });

  // ENG-447: a block carried across a persona going unlinked exports as the
  // member's Blocked list shows it.
  it('exports a carried identity block under the retired identity and the named persona name', async () => {
    const contributor = new BlocksExportContributor(
      repositoryWith<Block>({ find: jest.fn().mockResolvedValue([]) }),
      repositoryWith<IdentityBlock>({
        find: jest.fn().mockResolvedValue([
          {
            id: 'carried-block-1',
            blockerUserId: 'user-1',
            identityId: null,
            blockedSubprofileId: 'persona-1',
            retiredIdentityId: 'retired-identity-1',
            blockedNameSnapshot: 'Robin Nightform',
            createdAt: new Date('2026-02-01T00:00:00.000Z'),
          },
        ]),
      }),
    );

    await expect(contributor.buildContribution('user-1')).resolves.toEqual([
      {
        type: 'identity',
        id: 'carried-block-1',
        identityId: 'retired-identity-1',
        blockedName: 'Robin Nightform',
        createdAt: '2026-02-01T00:00:00.000Z',
      },
    ]);
  });
});
