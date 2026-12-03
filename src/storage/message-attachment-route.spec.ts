import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { EventEmitter } from 'events';
import { Response } from 'express';
import { PassThrough, Readable } from 'stream';
import { Repository } from 'typeorm';
import {
  messageAttachmentReferenceFromImageUrl,
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  toImageUrl,
} from '../common/image-url';
import { Message, MessageKind } from '../messaging/entities/message.entity';
import { groupJoinHistoryFloorCoversPredicate } from '../messaging/group-join-history-floor';
import {
  mailboxStaffHistoryFloorCoversPredicate,
  seatExcludedFromMailboxPredicate,
} from '../messaging/mailbox-seats';
import {
  MESSAGE_SUBJECT_TYPE,
  notModeratedMessagePredicate,
} from '../messaging/message-visibility-predicates';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { FilesController } from './files.controller';
import { MemberStorageKeysService } from './member-storage-keys.service';
import { PersonaImageKeysService } from './persona-image-keys.service';
import {
  messageAttachmentReference,
  parseMessageAttachmentReference,
} from './message-attachment-reference';
import {
  messageAttachmentRouteStorageKey,
  withMessageAttachmentRoute,
} from './message-attachment-route';
import { StorageService } from './storage.service';

/**
 * Final fix F1 (C1): the opaque message attachment route. The reference
 * itself, which messages render by it, and `FilesController` serving it.
 * The route's SQL is exercised on real Postgres by
 * `message-attachment-route.postgres.spec.ts`.
 */

const API_BASE_URL = 'https://api.example';
const MESSAGE_ID = '50000000-0000-4000-8000-000000000001';
const STAFF_ID = '10000000-0000-4000-8000-000000000001';
const VIEWER_ID = '10000000-0000-4000-8000-000000000011';
// Members-only images: the reference route reads for signed-in active
// members, so every caller below is one unless a test says otherwise.
const ACTIVE_VIEWER = { userId: VIEWER_ID, status: UserStatus.Active };
const ACTIVE_UPLOADER = { userId: STAFF_ID, status: UserStatus.Active };
const FILE_SEGMENT = '66666666-7777-4888-9999-000000000000';
const IMAGE_KEY = `message-images/${STAFF_ID}/${FILE_SEGMENT}.jpg`;
const DOCUMENT_KEY = `message-documents/${STAFF_ID}/${FILE_SEGMENT}.pdf`;
const LISTING_IDENTITY_ID = 'identity-listing';
const PROFILE_IDENTITY_ID = 'identity-profile';

const imageAttachment = {
  url: IMAGE_KEY,
  previewUrl: IMAGE_KEY,
  width: 800,
  height: 600,
  provider: 'upload',
};
const documentAttachment = {
  url: DOCUMENT_KEY,
  fileName: 'menu.pdf',
  byteSize: 1024,
  contentType: 'application/pdf',
  provider: 'upload',
};

describe('the message attachment reference', () => {
  beforeAll(() => setImageUrlBase(API_BASE_URL));
  afterAll(() => resetImageUrlBaseForTesting());

  it('names the message and its attachment index, and parses back', () => {
    const reference = messageAttachmentReference(MESSAGE_ID);

    expect(reference).toBe(`messages/${MESSAGE_ID}/0`);
    expect(parseMessageAttachmentReference(reference)).toEqual({
      messageId: MESSAGE_ID,
      attachmentIndex: 0,
    });
  });

  it.each([
    `messages/${MESSAGE_ID}/1`,
    `messages/${MESSAGE_ID}/../0`,
    `messages/not-a-uuid/0`,
    IMAGE_KEY,
    `messages/${MESSAGE_ID}`,
  ])('refuses %s', (value) => {
    expect(parseMessageAttachmentReference(value)).toBeNull();
  });

  it('resolves to the files route through toImageUrl', () => {
    expect(toImageUrl(messageAttachmentReference(MESSAGE_ID))).toBe(
      `${API_BASE_URL}/files/messages/${MESSAGE_ID}/0`,
    );
  });

  it('collapses its own resolved URL back to the reference on a write, and returns null for any other value', () => {
    expect(
      messageAttachmentReferenceFromImageUrl(
        `${API_BASE_URL}/files/messages/${MESSAGE_ID}/0`,
      ),
    ).toBe(`messages/${MESSAGE_ID}/0`);
    expect(
      messageAttachmentReferenceFromImageUrl(
        `${API_BASE_URL}/files/${IMAGE_KEY}`,
      ),
    ).toBeNull();
    expect(
      messageAttachmentReferenceFromImageUrl(
        `https://elsewhere.example/files/messages/${MESSAGE_ID}/0`,
      ),
    ).toBeNull();
  });
});

describe('withMessageAttachmentRoute', () => {
  const row = (overrides: Partial<Message>) =>
    ({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      senderIdentityId: LISTING_IDENTITY_ID,
      attachment: imageAttachment,
      ...overrides,
    }) as Message;

  it('renders an image sent as a business by reference, preview included, without touching the row', () => {
    const message = row({});

    const rendered = withMessageAttachmentRoute(message);

    expect(rendered.attachment).toEqual({
      ...imageAttachment,
      url: `messages/${MESSAGE_ID}/0`,
      previewUrl: `messages/${MESSAGE_ID}/0`,
    });
    expect(message.attachment).toBe(imageAttachment);
  });

  it('renders a document sent as a business by reference, keeping its name', () => {
    const rendered = withMessageAttachmentRoute(
      row({ kind: MessageKind.Document, attachment: documentAttachment }),
    );

    expect(rendered.attachment).toEqual({
      ...documentAttachment,
      url: `messages/${MESSAGE_ID}/0`,
    });
  });

  it('members-only images: renders a personal or group image and document by reference too, whoever sent it', () => {
    const personal = row({ senderIdentityId: PROFILE_IDENTITY_ID });
    const withNoIdentity = row({ senderIdentityId: null });
    const document = row({
      senderIdentityId: PROFILE_IDENTITY_ID,
      kind: MessageKind.Document,
      attachment: documentAttachment,
    });

    expect(withMessageAttachmentRoute(personal).attachment).toEqual({
      ...imageAttachment,
      url: `messages/${MESSAGE_ID}/0`,
      previewUrl: `messages/${MESSAGE_ID}/0`,
    });
    expect(withMessageAttachmentRoute(withNoIdentity).attachment).toEqual({
      ...imageAttachment,
      url: `messages/${MESSAGE_ID}/0`,
      previewUrl: `messages/${MESSAGE_ID}/0`,
    });
    expect(withMessageAttachmentRoute(document).attachment).toEqual({
      ...documentAttachment,
      url: `messages/${MESSAGE_ID}/0`,
    });
    expect(JSON.stringify(withMessageAttachmentRoute(personal))).not.toContain(
      STAFF_ID,
    );
  });

  it('leaves a gif and a sticker as they are', () => {
    const gif = row({ kind: MessageKind.Gif });
    const sticker = row({ kind: MessageKind.Sticker });

    expect(withMessageAttachmentRoute(gif)).toBe(gif);
    expect(withMessageAttachmentRoute(sticker)).toBe(sticker);
  });

  it('serves the stored key of the claimed kind only', () => {
    expect(
      messageAttachmentRouteStorageKey({
        kind: MessageKind.Image,
        attachment: imageAttachment,
      }),
    ).toBe(IMAGE_KEY);
    expect(
      messageAttachmentRouteStorageKey({
        kind: MessageKind.Document,
        attachment: imageAttachment,
      }),
    ).toBeNull();
    expect(
      messageAttachmentRouteStorageKey({
        kind: MessageKind.Image,
        attachment: { ...imageAttachment, url: `/files/${IMAGE_KEY}` },
      }),
    ).toBe(IMAGE_KEY);
  });
});

describe('FilesController: GET /files/messages/:messageId/0', () => {
  let storage: {
    createPresignedDownload: jest.Mock;
    validateImageMagicBytes: jest.Mock;
    validateImageMagicBytesWithMetadata: jest.Mock;
    openObjectStream: jest.Mock;
    headObject: jest.Mock;
  };
  let users: { findOne: jest.Mock };
  let messageQuery: {
    innerJoin: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    getOne: jest.Mock;
    addSelect: jest.Mock;
    getRawAndEntities: jest.Mock;
    select: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock;
    getRawOne: jest.Mock;
  };
  let controller: FilesController;
  let managerFindOne: jest.Mock;
  // PRD-423: the matched chat flag the viewability query reads alongside
  // the message (`findViewableMessageAttachment`), and the members-only
  // images flag saying whether the uploader's suspension applies.
  let isInMatchedChat: boolean;
  let isUploaderSuspensionApplied: boolean;

  beforeEach(() => {
    (
      FilesController as unknown as { validatedKeys: Map<string, number> }
    ).validatedKeys.clear();
    const validateImageMagicBytes = jest.fn().mockResolvedValue('valid');
    storage = {
      createPresignedDownload: jest.fn(),
      validateImageMagicBytes,
      // SEC-128: the route reads the verdict with the object's metadata; it
      // answers what `validateImageMagicBytes` answers, for an object
      // written a day ago (sealed).
      validateImageMagicBytesWithMetadata: jest.fn(async (key: string) => ({
        verdict: (await validateImageMagicBytes(key)) as string,
        lastModified: new Date(Date.now() - 24 * 60 * 60 * 1000),
        eTag: '"sealed-etag"',
      })),
      openObjectStream: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(Readable.from([Buffer.from('image-bytes')])),
        ),
      headObject: jest.fn().mockResolvedValue({ contentLength: 11 }),
    };
    users = { findOne: jest.fn() };
    messageQuery = {
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
      addSelect: jest.fn().mockReturnThis(),
      // Reads whatever `getOne` is set to resolve, plus both flags.
      getRawAndEntities: jest.fn(async () => {
        const message: unknown = await messageQuery.getOne();
        return message
          ? {
              entities: [message],
              raw: [
                {
                  is_in_matched_chat: isInMatchedChat,
                  is_uploader_suspension_applied: isUploaderSuspensionApplied,
                },
              ],
            }
          : { entities: [], raw: [] };
      }),
      // The document download's display-name lookup.
      select: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ fileName: 'menu.pdf' }),
    };
    isInMatchedChat = false;
    // By default the message is a business reply, whose uploader's status
    // is never read.
    isUploaderSuspensionApplied = false;
    managerFindOne = jest.fn((entity: unknown) =>
      Promise.resolve(
        entity === User
          ? { id: STAFF_ID, status: UserStatus.Active }
          : { id: 'conversation-1', isGoTogetherChat: false },
      ),
    );
    controller = new FilesController(
      storage as unknown as StorageService,
      users as unknown as Repository<User>,
      {
        createQueryBuilder: jest.fn().mockReturnValue(messageQuery),
        // PRD-423: the matched chat uploader rule reads the conversation and
        // the uploader through the manager. An ordinary thread by default.
        manager: { findOne: managerFindOne },
      } as unknown as Repository<Message>,
      // T17: no persona-scoped key is served here.
      {
        findServingRegistration: jest.fn().mockResolvedValue(null),
      } as unknown as PersonaImageKeysService,
      // No VJ key is served here, so no staff grant is read.
      {
        exists: jest.fn().mockResolvedValue(false),
      } as unknown as Repository<UserStaffRole>,
      // SEC-136: no owner-free member avatar key is served here.
      {
        findServingRegistration: jest.fn().mockResolvedValue(null),
      } as unknown as MemberStorageKeysService,
    );
  });

  function streamingResponse(method = 'GET') {
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (chunk: Buffer) => chunks.push(chunk));
    const headers: Record<string, string> = {};
    // `pipeline` detaches listeners from `response.req`, so the stand-in
    // request is an emitter.
    const response = Object.assign(sink, {
      req: Object.assign(new EventEmitter(), { method }),
      setHeader: jest.fn((name: string, value: string) => {
        headers[name] = value;
      }),
      status: jest.fn(),
      redirect: jest.fn(),
    });
    response.status.mockReturnValue(response);
    // A HEAD answer ends without a body; a GET's end comes from `pipeline`.
    if (method === 'HEAD') {
      Object.assign(response, { end: jest.fn() });
    }
    return { response, headers, body: () => Buffer.concat(chunks) };
  }

  const serveReference = (
    user: unknown,
    response: unknown,
    download?: string,
  ) =>
    controller.serve(
      `messages/${MESSAGE_ID}/0`.split('/'),
      user as never,
      response as Response,
      download,
    );

  it('refuses an anonymous request with 401', async () => {
    const { response } = streamingResponse();

    await expect(serveReference(null, response)).rejects.toThrow(
      UnauthorizedException,
    );
    expect(messageQuery.getOne).not.toHaveBeenCalled();
  });

  it('refuses with 404 when the requester may not see the message, and reads no bytes', async () => {
    const { response } = streamingResponse();

    await expect(serveReference(ACTIVE_VIEWER, response)).rejects.toThrow(
      NotFoundException,
    );
    expect(storage.validateImageMagicBytes).not.toHaveBeenCalled();
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('members-only images: refuses an account that is not active with 404 before any read', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: imageAttachment,
    });
    for (const status of [UserStatus.Suspended, UserStatus.Deactivated]) {
      const { response } = streamingResponse();

      await expect(
        serveReference({ userId: VIEWER_ID, status }, response),
      ).rejects.toThrow(NotFoundException);
    }
    expect(messageQuery.getRawAndEntities).not.toHaveBeenCalled();
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });

  it('members-only images: serves platform staff whatever their own account status', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: imageAttachment,
    });
    const { response, body } = streamingResponse();

    await serveReference(
      { userId: VIEWER_ID, status: UserStatus.Suspended, role: 'moderator' },
      response,
    );

    expect(body().toString()).toBe('image-bytes');
  });

  it('asks for that one message under the seat rules, the staff history floor and the group join floor', async () => {
    const { response } = streamingResponse();

    await serveReference(ACTIVE_VIEWER, response).catch(() => null);

    expect(messageQuery.where).toHaveBeenCalledWith('message.id = :messageId', {
      messageId: MESSAGE_ID,
    });
    const clauses = messageQuery.andWhere.mock.calls.map(
      ([clause]: [string]) => clause,
    );
    expect(clauses).toContain(
      `NOT ${seatExcludedFromMailboxPredicate('message.conversation_id', ':userId')}`,
    );
    expect(clauses).toContain(
      `NOT ${mailboxStaffHistoryFloorCoversPredicate('message.created_at', 'participant')}`,
    );
    // PRD-400: a member who joined a group later reaches only what was
    // posted after they joined.
    expect(clauses).toContain(
      `NOT ${groupJoinHistoryFloorCoversPredicate('message.created_at', 'participant')}`,
    );
    // ENG-401: a member who left reaches only what was posted before they left.
    expect(clauses).toContain(
      '(participant.left_at IS NULL OR message.created_at <= participant.left_at)',
    );
    // Fix round N1: a taken-down message is refused.
    expect(messageQuery.andWhere).toHaveBeenCalledWith(
      notModeratedMessagePredicate('message'),
      { messageSubjectType: MESSAGE_SUBJECT_TYPE },
    );
    // Members-only images: a personal or group message qualifies too, so
    // no clause filters on who sent it or which conversation holds it.
    expect(
      clauses.some(
        (clause) =>
          typeof clause === 'string' &&
          (clause.includes('"attachment_sender_identity"') ||
            clause.includes('"attachment_matched_chat"')),
      ),
    ).toBe(false);
    expect(messageQuery.innerJoin).toHaveBeenCalledWith(
      'conversation_participants',
      'participant',
      expect.stringContaining('participant.user_id = :userId'),
      { userId: VIEWER_ID },
    );
  });

  it('streams an image it may see, with no redirect, and no header naming the uploader', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: imageAttachment,
    });
    const { response, headers, body } = streamingResponse();

    await serveReference(ACTIVE_VIEWER, response);

    expect(body().toString()).toBe('image-bytes');
    expect(response.redirect).not.toHaveBeenCalled();
    expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    expect(headers['Content-Type']).toBe('image/jpeg');
    // A constant name: the object's uuid stays on the server.
    expect(headers['Content-Disposition']).toBe('inline; filename="photo.jpg"');
    expect(JSON.stringify(headers)).not.toContain(FILE_SEGMENT);
    // The reference names one message's one attachment, which never
    // changes, so the browser alone may keep it for the redirect window.
    expect(headers['Cache-Control']).toBe('private, max-age=240');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(JSON.stringify(headers)).not.toContain(STAFF_ID);
    // The uploader's account status is not consulted, see the route's doc.
    expect(users.findOne).not.toHaveBeenCalled();
  });

  describe('PRD-423: a matched Go together chat attachment', () => {
    const matchedChatImage = {
      id: MESSAGE_ID,
      conversationId: 'conversation-1',
      kind: MessageKind.Image,
      attachment: imageAttachment,
    };

    function seatInMatchedChat(uploaderStatus: UserStatus) {
      isInMatchedChat = true;
      isUploaderSuspensionApplied = true;
      managerFindOne.mockImplementation((entity: unknown) =>
        Promise.resolve(
          entity === User ? { id: STAFF_ID, status: uploaderStatus } : null,
        ),
      );
      messageQuery.getOne.mockResolvedValue(matchedChatImage);
    }

    it('reads nothing more for a business reply outside a matched chat', async () => {
      messageQuery.getOne.mockResolvedValue(matchedChatImage);
      const { response } = streamingResponse();

      await serveReference(ACTIVE_VIEWER, response);

      // Both flags ride the viewability query itself.
      expect(messageQuery.addSelect).toHaveBeenCalledWith(
        expect.stringContaining('"attachment_matched_chat"'),
        'is_in_matched_chat',
      );
      expect(messageQuery.addSelect).toHaveBeenCalledWith(
        expect.stringContaining('"attachment_sender_identity"'),
        'is_uploader_suspension_applied',
      );
      expect(managerFindOne).not.toHaveBeenCalled();
    });

    it('withholds a suspended or banned uploader photo, as the key route does', async () => {
      seatInMatchedChat(UserStatus.Suspended);
      const { response } = streamingResponse();

      await expect(serveReference(ACTIVE_VIEWER, response)).rejects.toThrow(
        NotFoundException,
      );
      expect(storage.openObjectStream).not.toHaveBeenCalled();
    });

    it('serves an active uploader photo, and a suspended one to the uploader themself', async () => {
      seatInMatchedChat(UserStatus.Active);
      const first = streamingResponse();
      await serveReference(ACTIVE_VIEWER, first.response);
      expect(first.body().toString()).toBe('image-bytes');

      seatInMatchedChat(UserStatus.Suspended);
      const second = streamingResponse();
      await serveReference(ACTIVE_UPLOADER, second.response);
      expect(second.body().toString()).toBe('image-bytes');
    });
  });

  describe('members-only images: a personal or group message attachment', () => {
    const personalImage = {
      id: MESSAGE_ID,
      conversationId: 'conversation-2',
      kind: MessageKind.Image,
      attachment: imageAttachment,
    };

    function sentAsMember(uploaderStatus: UserStatus) {
      isInMatchedChat = false;
      isUploaderSuspensionApplied = true;
      managerFindOne.mockImplementation((entity: unknown) =>
        Promise.resolve(
          entity === User ? { id: STAFF_ID, status: uploaderStatus } : null,
        ),
      );
      messageQuery.getOne.mockResolvedValue(personalImage);
    }

    it('streams it to a participant, with no redirect', async () => {
      sentAsMember(UserStatus.Active);
      const { response, body } = streamingResponse();

      await serveReference(ACTIVE_VIEWER, response);

      expect(body().toString()).toBe('image-bytes');
      expect(response.redirect).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('withholds a suspended or banned uploader photo from other members, as the key route does', async () => {
      sentAsMember(UserStatus.Suspended);
      const { response } = streamingResponse();

      await expect(serveReference(ACTIVE_VIEWER, response)).rejects.toThrow(
        NotFoundException,
      );
      expect(storage.openObjectStream).not.toHaveBeenCalled();
    });

    it('serves a suspended uploader photo to the uploader themself', async () => {
      sentAsMember(UserStatus.Suspended);
      const { response, body } = streamingResponse();

      await serveReference(ACTIVE_UPLOADER, response);

      expect(body().toString()).toBe('image-bytes');
    });
  });

  it('signs an attachment disposition for the Save button', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: imageAttachment,
    });
    const { response, headers } = streamingResponse();

    await serveReference(ACTIVE_VIEWER, response, '1');

    expect(headers['Content-Disposition']).toBe(
      'attachment; filename="photo.jpg"',
    );
  });

  it('answers HEAD from the object metadata without opening the body', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: imageAttachment,
    });
    const { response, headers } = streamingResponse('HEAD');

    await serveReference(ACTIVE_VIEWER, response);

    expect(storage.openObjectStream).not.toHaveBeenCalled();
    expect(headers['Content-Length']).toBe('11');
    expect((response as unknown as { end: jest.Mock }).end).toHaveBeenCalled();
  });

  it('streams a document as the sandboxed download every document gets', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Document,
      attachment: documentAttachment,
    });
    storage.openObjectStream.mockImplementation(() =>
      Promise.resolve(Readable.from([Buffer.from('%PDF-1.7')])),
    );
    const { response, headers, body } = streamingResponse();

    await serveReference(ACTIVE_VIEWER, response);

    expect(body().toString()).toBe('%PDF-1.7');
    expect(headers['Content-Disposition']).toMatch(/^attachment;/);
    expect(JSON.stringify(headers)).not.toContain(STAFF_ID);
  });

  it('refuses a message whose stored key is not of its own kind', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: { ...imageAttachment, url: DOCUMENT_KEY },
    });
    const { response } = streamingResponse();

    await expect(serveReference(ACTIVE_VIEWER, response)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('refuses bytes that fail the magic-byte check', async () => {
    messageQuery.getOne.mockResolvedValue({
      id: MESSAGE_ID,
      kind: MessageKind.Image,
      attachment: imageAttachment,
    });
    storage.validateImageMagicBytes.mockResolvedValue('mismatch');
    const { response } = streamingResponse();

    await expect(serveReference(ACTIVE_VIEWER, response)).rejects.toThrow(
      NotFoundException,
    );
    expect(storage.openObjectStream).not.toHaveBeenCalled();
  });
});
