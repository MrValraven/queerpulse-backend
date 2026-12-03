import { Repository } from 'typeorm';
import { ConversationPinnedMessage } from './entities/conversation-pinned-message.entity';
import { PinnedMessagesExportContributor } from './messaging-export-contributors';

const MEMBER_ID = 'user-1';

describe('PinnedMessagesExportContributor', () => {
  let find: jest.Mock;
  let contributor: PinnedMessagesExportContributor;

  beforeEach(() => {
    find = jest.fn().mockResolvedValue([]);
    contributor = new PinnedMessagesExportContributor({
      find,
    } as unknown as Repository<ConversationPinnedMessage>);
  });

  it('rides on the messages category under its own archive key', () => {
    expect(contributor.category).toBe('messages');
    expect(contributor.archiveKey).toBe('pinnedMessages');
  });

  it('reads only the pins the member made, oldest first', async () => {
    await expect(contributor.buildContribution(MEMBER_ID)).resolves.toEqual([]);

    expect(find).toHaveBeenCalledWith({
      where: { pinnedBy: MEMBER_ID },
      order: { pinnedAt: 'ASC' },
    });
  });

  it('writes each pin as the conversation, the message by id and the time, with no message text', async () => {
    find.mockResolvedValueOnce([
      {
        id: 'pin-1',
        conversationId: 'conversation-1',
        messageId: 'message-1',
        pinnedBy: MEMBER_ID,
        pinnedAt: new Date('2026-08-01T12:00:00.000Z'),
      },
    ]);

    await expect(contributor.buildContribution(MEMBER_ID)).resolves.toEqual([
      {
        conversationId: 'conversation-1',
        messageId: 'message-1',
        pinnedAt: '2026-08-01T12:00:00.000Z',
      },
    ]);
  });
});
