import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { IdentityStaffPreference } from '../identities/entities/identity-staff-preference.entity';
import { ConversationPinnedMessage } from './entities/conversation-pinned-message.entity';
import { GroupInvite } from './entities/group-invite.entity';
import { MessageHide } from './entities/message-hide.entity';
import { MessageReaction } from './entities/message-reaction.entity';
import { MessageStar } from './entities/message-star.entity';

/**
 * `messages` -> `messageActivity`: the member's reactions and stars, the
 * messages they hid for themselves, the group chat invites they sent and
 * received (the other person by id), and, for a business mailbox they answer
 * from, whether they allow their name on the replies they send.
 */
@ExportContributor({
  covers: [
    MessageReaction,
    MessageStar,
    MessageHide,
    GroupInvite,
    IdentityStaffPreference,
  ],
})
export class MessageActivityExportContributor implements DataExportContribution {
  readonly category = 'messages';
  readonly archiveKey = 'messageActivity';

  constructor(
    @InjectRepository(MessageReaction)
    private readonly messageReactions: Repository<MessageReaction>,
    @InjectRepository(MessageStar)
    private readonly messageStars: Repository<MessageStar>,
    @InjectRepository(MessageHide)
    private readonly messageHides: Repository<MessageHide>,
    @InjectRepository(GroupInvite)
    private readonly groupInvites: Repository<GroupInvite>,
    @InjectRepository(IdentityStaffPreference)
    private readonly staffPreferences: Repository<IdentityStaffPreference>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [reactions, stars, hides, invites, namingPreferences] =
      await Promise.all([
        // `message_reactions` has no timestamp, so its rows keep table order.
        this.messageReactions.find({ where: { userId } }),
        this.messageStars.find({
          where: { userId },
          order: { createdAt: 'ASC' },
        }),
        this.messageHides.find({
          where: { userId },
          order: { createdAt: 'ASC' },
        }),
        this.groupInvites.find({
          where: [{ inviterId: userId }, { inviteeId: userId }],
          order: { createdAt: 'ASC' },
        }),
        this.staffPreferences.find({ where: { userId } }),
      ]);
    return [
      ...reactions.map((reaction) => ({
        type: 'reaction' as const,
        messageId: reaction.messageId,
        key: reaction.key,
      })),
      ...stars.map((star) => ({
        type: 'star' as const,
        messageId: star.messageId,
        createdAt: star.createdAt.toISOString(),
      })),
      ...hides.map((hide) => ({
        type: 'hiddenForMe' as const,
        messageId: hide.messageId,
        createdAt: hide.createdAt.toISOString(),
      })),
      ...invites.map((invite) => {
        const isSent = invite.inviterId === userId;
        return {
          type: 'groupInvite' as const,
          direction: isSent ? ('sent' as const) : ('received' as const),
          conversationId: invite.conversationId,
          counterpartyId: isSent ? invite.inviteeId : invite.inviterId,
          status: invite.status,
          createdAt: invite.createdAt.toISOString(),
          respondedAt: isoOrNull(invite.respondedAt),
        };
      }),
      ...namingPreferences.map((preference) => ({
        type: 'mailboxNaming' as const,
        identityId: preference.identityId,
        shouldAllowNaming: preference.shouldAllowNaming,
      })),
    ];
  }
}

/**
 * `messages` -> `pinnedMessages`: the messages the member pinned, as their
 * own pin rows (the conversation, the message by id and when they pinned
 * it), oldest first. The message text stays with the `messages` section,
 * which already carries what the member may take of each conversation.
 */
@ExportContributor({ covers: [ConversationPinnedMessage] })
export class PinnedMessagesExportContributor implements DataExportContribution {
  readonly category = 'messages';
  readonly archiveKey = 'pinnedMessages';

  constructor(
    @InjectRepository(ConversationPinnedMessage)
    private readonly pinnedMessages: Repository<ConversationPinnedMessage>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const pins = await this.pinnedMessages.find({
      where: { pinnedBy: userId },
      order: { pinnedAt: 'ASC' },
    });
    return pins.map((pin) => ({
      conversationId: pin.conversationId,
      messageId: pin.messageId,
      pinnedAt: pin.pinnedAt.toISOString(),
    }));
  }
}
