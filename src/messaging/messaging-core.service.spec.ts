import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, Repository } from 'typeorm';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { IdentityAttributionService } from '../identities/identity-attribution.service';
import { IdentitiesService } from '../identities/identities.service';
import { Sticker } from '../stickers/entities/sticker.entity';
import { Profile } from '../users/entities/profile.entity';
import { UsersService } from '../users/users.service';
import { Conversation } from './entities/conversation.entity';
import { ConversationParticipant } from './entities/conversation-participant.entity';
import { ConversationPinnedMessage } from './entities/conversation-pinned-message.entity';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import {
  DocumentAttachment,
  GifAttachment,
  Message,
  MessageKind,
} from './entities/message.entity';
import { MessageReaction } from './entities/message-reaction.entity';
import { MessageStar } from './entities/message-star.entity';
import { MessageHide } from './entities/message-hide.entity';
import { MessagingCoreService } from './messaging-core.service';

/**
 * M8 — the client-controlled `forwarded` flag must NOT bypass the attachment
 * ownership check. Whether an image attachment the sender does not own may be
 * sent is derived server-side (does an accessible image message already carry
 * that exact key?), never from the boolean the client asserts.
 */
const SENDER = '11111111-1111-1111-1111-111111111111';
const OTHER_UPLOADER = '22222222-2222-2222-2222-222222222222';
const ASSET_UUID = '33333333-3333-3333-3333-333333333333';

// A well-formed `message-image` key whose embedded uploader id is NOT the
// sender (so the "own upload" branch never applies — only a genuine forward
// could legitimise it).
const FOREIGN_KEY = `message-images/${OTHER_UPLOADER}/${ASSET_UUID}.jpg`;
// A key the sender genuinely uploaded (embedded owner id === sender).
const OWN_KEY = `message-images/${SENDER}/${ASSET_UUID}.jpg`;

// PRD-226: the document twins of the two image keys above.
const FOREIGN_DOCUMENT_KEY = `message-documents/${OTHER_UPLOADER}/${ASSET_UUID}.pdf`;
const OWN_DOCUMENT_KEY = `message-documents/${SENDER}/${ASSET_UUID}.pdf`;

function imageAttachment(key: string): GifAttachment {
  return {
    url: key,
    previewUrl: key,
    width: 10,
    height: 10,
    provider: 'upload',
  };
}

function documentAttachment(key: string): DocumentAttachment {
  return {
    url: key,
    fileName: 'lease.pdf',
    byteSize: 1024,
    contentType: 'application/pdf',
    provider: 'upload',
  };
}

// Task 7: a fixed profile identity every test's sender resolves to, and a
// participant seat carrying it, so `postMessage`'s `assertMaySendAs` guard
// passes trivially, keeping this M8/PRD-226 suite focused on attachment
// ownership alone.
const SENDER_IDENTITY_ID = '44444444-4444-4444-4444-444444444444';

function build(accessibleForwardCount: number) {
  const getCount = jest.fn().mockResolvedValue(accessibleForwardCount);
  const queryBuilder = {
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getCount,
  };
  const messages = {
    findOne: jest.fn().mockResolvedValue(null),
    createQueryBuilder: jest.fn(() => queryBuilder),
    create: jest.fn((entity: unknown) => entity),
    save: jest.fn((entity: Record<string, unknown>) =>
      Promise.resolve({ id: 'saved-message-id', ...entity }),
    ),
  };
  const participants = {
    find: jest.fn().mockResolvedValue([{ identityId: SENDER_IDENTITY_ID }]),
    // CW-05: `assertMaySendAs` now asks for the sender's own seat directly
    // through `exist`, an existence check on the exact pair it needs.
    exist: jest.fn().mockResolvedValue(true),
  };
  const identities = {
    resolveProfileIdentityId: jest.fn().mockResolvedValue(SENDER_IDENTITY_ID),
    assertMayActAs: jest.fn().mockResolvedValue(undefined),
  };
  const empty = {} as Record<string, never>;
  const service = new MessagingCoreService(
    empty as unknown as Repository<Conversation>,
    participants as unknown as Repository<ConversationParticipant>,
    messages as unknown as Repository<Message>,
    empty as unknown as Repository<MessageReaction>,
    empty as unknown as Repository<ConversationPinnedMessage>,
    empty as unknown as Repository<MessageStar>,
    empty as unknown as Repository<MessageHide>,
    empty as unknown as Repository<ContentModeration>,
    empty as unknown as Repository<Profile>,
    empty as unknown as Repository<Sticker>,
    empty as unknown as DataSource,
    empty as unknown as EventEmitter2,
    empty as unknown as UsersService,
    identities as unknown as IdentitiesService,
    // Task 11: unused, `buildPostResult` is short-circuited below.
    {
      buildStaffNameResolver: jest
        .fn()
        .mockResolvedValue({ resolve: () => null }),
    } as unknown as IdentityAttributionService,
  );
  // Short-circuit the hydration that a genuinely-accepted send would run — this
  // suite only asserts the ownership/forward decision, not the response shape.
  const buildPostResult = jest
    .spyOn(service, 'buildPostResult')
    .mockResolvedValue({
      view: {} as never,
      response: {} as never,
      isNew: true,
    });
  return { service, messages, getCount, buildPostResult };
}

describe('MessagingCoreService.postMessage — image attachment ownership (M8)', () => {
  it('still rejects a foreign attachment when forwarded:true but no accessible source exists', async () => {
    const { service, buildPostResult } = build(0);

    await expect(
      service.postMessage(
        'conversation-1',
        SENDER,
        'here you go',
        undefined,
        undefined,
        true, // client asserts forwarded — must NOT be trusted
        'image',
        imageAttachment(FOREIGN_KEY),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(buildPostResult).not.toHaveBeenCalled();
  });

  it('rejects a foreign attachment on a fresh (non-forward) send', async () => {
    const { service } = build(0);

    await expect(
      service.postMessage(
        'conversation-1',
        SENDER,
        'here you go',
        undefined,
        undefined,
        false,
        'image',
        imageAttachment(FOREIGN_KEY),
      ),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows a foreign attachment ONLY when an accessible source message proves genuine access — even with forwarded:false', async () => {
    const { service, getCount, buildPostResult } = build(1);

    await service.postMessage(
      'conversation-1',
      SENDER,
      'forwarding this',
      undefined,
      undefined,
      false, // the flag is irrelevant: server-derived access is what matters
      'image',
      imageAttachment(FOREIGN_KEY),
    );

    expect(getCount).toHaveBeenCalledTimes(1);
    expect(buildPostResult).toHaveBeenCalledTimes(1);
  });

  it("skips the forward lookup entirely for the sender's own upload", async () => {
    const { service, messages, buildPostResult } = build(0);

    await service.postMessage(
      'conversation-1',
      SENDER,
      'my own photo',
      undefined,
      undefined,
      false,
      'image',
      imageAttachment(OWN_KEY),
    );

    // Owner match short-circuits before any accessible-forward query runs.
    expect(messages.createQueryBuilder).not.toHaveBeenCalled();
    expect(buildPostResult).toHaveBeenCalledTimes(1);
  });
});

// PRD-226: a document attachment goes through the IDENTICAL ownership/forward
// rule as an image (see `MessagingCoreService.postMessage`'s `document`
// branch) — mirrors the image suite above against `MessageKind.Document`.
describe('MessagingCoreService.postMessage — document attachment ownership (PRD-226)', () => {
  it('rejects a foreign document attachment when forwarded:true but no accessible source exists', async () => {
    const { service, buildPostResult } = build(0);

    await expect(
      service.postMessage(
        'conversation-1',
        SENDER,
        'here you go',
        undefined,
        undefined,
        true, // client asserts forwarded — must NOT be trusted
        'document',
        documentAttachment(FOREIGN_DOCUMENT_KEY),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(buildPostResult).not.toHaveBeenCalled();
  });

  it('allows a foreign document attachment ONLY when an accessible source message proves genuine access', async () => {
    const { service, getCount, buildPostResult } = build(1);

    await service.postMessage(
      'conversation-1',
      SENDER,
      'forwarding this',
      undefined,
      undefined,
      false,
      'document',
      documentAttachment(FOREIGN_DOCUMENT_KEY),
    );

    expect(getCount).toHaveBeenCalledTimes(1);
    expect(buildPostResult).toHaveBeenCalledTimes(1);
  });

  it("skips the forward lookup entirely for the sender's own upload", async () => {
    const { service, messages, buildPostResult } = build(0);

    await service.postMessage(
      'conversation-1',
      SENDER,
      'my own lease',
      undefined,
      undefined,
      false,
      'document',
      documentAttachment(OWN_DOCUMENT_KEY),
    );

    expect(messages.createQueryBuilder).not.toHaveBeenCalled();
    expect(buildPostResult).toHaveBeenCalledTimes(1);
  });

  it('stores the English File label when a document body arrives as the raw catalog key', async () => {
    const { service, messages } = build(0);

    await service.postMessage(
      'conversation-1',
      SENDER,
      'messages:attachments.documentFallbackText',
      undefined,
      undefined,
      true,
      'document',
      documentAttachment(OWN_DOCUMENT_KEY),
    );

    expect(messages.create).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'File' }),
    );
  });

  it('stores the English Photo label when an image body arrives as the raw catalog key', async () => {
    const { service, messages } = build(0);

    await service.postMessage(
      'conversation-1',
      SENDER,
      'messages:attachments.fallbackText',
      undefined,
      undefined,
      false,
      'image',
      imageAttachment(OWN_KEY),
    );

    expect(messages.create).toHaveBeenCalledWith(
      expect.objectContaining({ body: 'Photo' }),
    );
  });

  it('rejects a document attachment missing fileName/byteSize/contentType', async () => {
    const { service, buildPostResult } = build(0);

    await expect(
      service.postMessage(
        'conversation-1',
        SENDER,
        'my own lease',
        undefined,
        undefined,
        false,
        'document',
        { url: OWN_DOCUMENT_KEY, provider: 'upload' },
      ),
    ).rejects.toThrow(BadRequestException);
    expect(buildPostResult).not.toHaveBeenCalled();
  });

  it('rejects a document attachment whose byteSize exceeds the message-document cap', async () => {
    const { service, buildPostResult } = build(0);
    const oversized = {
      ...documentAttachment(OWN_DOCUMENT_KEY),
      byteSize: 21 * 1024 * 1024, // over the 20 MB message-document cap
    };

    await expect(
      service.postMessage(
        'conversation-1',
        SENDER,
        'my own lease',
        undefined,
        undefined,
        false,
        'document',
        oversized,
      ),
    ).rejects.toThrow(BadRequestException);
    expect(buildPostResult).not.toHaveBeenCalled();
  });
});

// Members-only images (2026-12-02): an inbox row previews an image or
// document by its message reference whichever context its caller passes.
// `toConversationResponse`, the group list row and the invite preview pass
// no identity context at all.
describe('MessagingCoreService.buildLastMessagePreview: attachment route', () => {
  const PREVIEW_MESSAGE_ID = '55555555-5555-4555-8555-555555555555';
  const API_BASE_URL = 'https://api.example';
  beforeAll(() => setImageUrlBase(API_BASE_URL));
  afterAll(() => resetImageUrlBaseForTesting());

  function previewMessage(
    kind: MessageKind,
    attachment: GifAttachment | DocumentAttachment,
  ): Message {
    return {
      id: PREVIEW_MESSAGE_ID,
      conversationId: 'conversation-1',
      senderId: OTHER_UPLOADER,
      senderIdentityId: null,
      body: '',
      kind,
      attachment,
      systemEvent: null,
      createdAt: new Date('2026-12-01T10:00:00.000Z'),
      editedAt: null,
      clientMessageId: null,
      forwarded: false,
    } as unknown as Message;
  }

  it.each([
    ['an image', MessageKind.Image, imageAttachment(FOREIGN_KEY)],
    [
      'a document',
      MessageKind.Document,
      documentAttachment(FOREIGN_DOCUMENT_KEY),
    ],
  ] as const)(
    'previews %s by reference for a caller with no identity context',
    (_label, kind, attachment) => {
      const { service } = build(0);

      const preview = service.buildLastMessagePreview(
        previewMessage(kind, attachment),
        'conversation-1',
        new Map(),
        [],
        SENDER,
      );

      expect(preview.attachment?.url).toBe(
        `${API_BASE_URL}/files/messages/${PREVIEW_MESSAGE_ID}/0`,
      );
      expect(JSON.stringify(preview.attachment)).not.toContain(OTHER_UPLOADER);
    },
  );
});
