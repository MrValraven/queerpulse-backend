import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { EventEmitter } from 'events';
import { Response } from 'express';
import { PassThrough, Readable } from 'stream';
import { Repository } from 'typeorm';
import { IdentityKind } from '../identities/entities/identity.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { Message } from '../messaging/entities/message.entity';
import {
  groupJoinHistoryFloorCoversPredicate,
  isCoveredByGroupJoinHistoryFloor,
} from '../messaging/group-join-history-floor';
import {
  describeDirectThreadSeats,
  isCoveredByMailboxStaffFloor,
  isSeatExcludedFromMailbox,
  mailboxStaffHistoryFloorCoversPredicate,
  NO_MAILBOX_IDENTITY_BLOCKS,
  seatExcludedFromMailboxPredicate,
} from '../messaging/mailbox-seats';
import { notModeratedMessagePredicate } from '../messaging/message-visibility-predicates';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
  toImageUrlByReference,
} from '../common/image-url';
import { SERVABLE_PUBLIC_COPY_SQL } from '../public-copies/public-copy-eligibility';
import {
  FilesController,
  GATHERING_PHOTO_PARTICIPANT_SQL,
} from './files.controller';
import { SERVABLE_HOMEPAGE_LANDING_KEY_SQL } from './homepage-landing-key-route';
import { mediaReferenceVersion } from './media-reference-version';
import { MemberStorageKeysService } from './member-storage-keys.service';
import { PersonaImageKeysService } from './persona-image-keys.service';
import {
  contentTypeForStorageKey,
  magicBytesMatchContentType,
} from './served-object';
import { StorageService } from './storage.service';

const PRESIGNED_DOWNLOAD =
  'https://queerpulse-prod.storage.railway.app/key?X-Amz-Signature=abc';

const USER_SEGMENT = '11111111-2222-3333-4444-555555555555';
const FILE_SEGMENT = '66666666-7777-8888-9999-000000000000';

const AVATAR_KEY = `avatars/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`;
const WORK_KEY = `work/${USER_SEGMENT}/${FILE_SEGMENT}.png`;
const STORY_COVER_KEY = `story-covers/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
const GATHERING_KEY = `gathering-photos/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`;
const MESSAGE_IMAGE_KEY = `message-images/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`;
const MESSAGE_DOCUMENT_KEY = `message-documents/${USER_SEGMENT}/${FILE_SEGMENT}.pdf`;

// Members-only images: every object is served to a signed-in ACTIVE member,
// so the callers below carry an active status unless a test says otherwise.
const LOGGED_IN = {
  userId: USER_SEGMENT,
  email: 'member@example.com',
  status: 'active',
};
// A signed-in member with an active account, by id.
const activeMember = (userId: string) => ({ userId, status: 'active' });
// SEC-128: an object written a day ago, long past every presigned PUT that
// could still overwrite it.
const SEALED_LAST_MODIFIED = new Date(Date.now() - 24 * 60 * 60 * 1000);
const EXPECTED_HISTORY_FLOOR_CLAUSE = `NOT ${mailboxStaffHistoryFloorCoversPredicate('message.created_at', 'participant')}`;
// PRD-400: the requester's group join floor.
const EXPECTED_JOIN_FLOOR_CLAUSE = `NOT ${groupJoinHistoryFloorCoversPredicate('message.created_at', 'participant')}`;
// SEC-29: the message takedown clause the by-message route composes too.
const EXPECTED_NOT_MODERATED_CLAUSE = notModeratedMessagePredicate('message');
// ENG-401: the requester's `leftAt` read ceiling, pinned as literal SQL.
const EXPECTED_LEFT_AT_CEILING_CLAUSE =
  '(participant.left_at IS NULL OR message.created_at <= participant.left_at)';
// A logged-in member who did NOT upload the gathering photo (their id differs
// from the `<ownerUserId>` segment embedded in GATHERING_KEY).
const OTHER_MEMBER = {
  userId: '99999999-8888-7777-6666-555555555555',
  email: 'other@example.com',
  status: 'active',
};

describe('FilesController', () => {
  let controller: FilesController;
  let storage: {
    createPresignedDownload: jest.Mock;
    validateImageMagicBytes: jest.Mock;
    validateImageMagicBytesWithMetadata: jest.Mock;
    openObjectStream: jest.Mock;
  };
  let users: { findOne: jest.Mock; query: jest.Mock };
  let messageQueryBuilder: {
    innerJoin: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    getExists: jest.Mock;
  };
  let messages: { createQueryBuilder: jest.Mock };
  let personaImageKeys: { findServingRegistration: jest.Mock };
  let memberStorageKeys: { findServingRegistration: jest.Mock };
  // The staff grants each user id holds, read by the VJ key branch.
  let grantsByUserId: Map<string, string[]>;
  let staffRoles: { exists: jest.Mock };
  // The mocks every serve answers through. `serve` hands the route a fresh
  // streaming sink per call that shares them, so a redirect and a streamed
  // image (message images, gathering photos) are both observed here.
  let response: {
    redirect: jest.Mock;
    setHeader: jest.Mock;
    status: jest.Mock;
  };

  beforeEach(() => {
    // The per-process validated-key memo is static, so isolate it between tests
    // (an earlier `'valid'` verdict would otherwise let a later test skip the
    // magic-byte check for the same key).
    (
      FilesController as unknown as { validatedKeys: Map<string, number> }
    ).validatedKeys.clear();
    // Default: bytes match the declared image type, so serving proceeds.
    const validateImageMagicBytes = jest.fn().mockResolvedValue('valid');
    storage = {
      createPresignedDownload: jest.fn().mockResolvedValue(PRESIGNED_DOWNLOAD),
      validateImageMagicBytes,
      // SEC-128: the route reads the verdict with the object's metadata. By
      // default it answers whatever `validateImageMagicBytes` answers, for
      // an object written long before its presigned PUT expired (sealed),
      // so the tests that drive the plain verdict keep working unchanged.
      validateImageMagicBytesWithMetadata: jest.fn(async (key: string) => ({
        verdict: (await validateImageMagicBytes(key)) as string,
        lastModified: SEALED_LAST_MODIFIED,
        eTag: '"sealed-etag"',
      })),
      openObjectStream: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(Readable.from([Buffer.from('%PDF-1.7')])),
        ),
    };
    // Default: the key owner is not a withheld (suspended) member, so serving
    // proceeds. `null` stands in for "no matching owner row" — the gate only
    // withholds on a resolved Suspended owner.
    // `query` answers the raw reads (scene, landing and forum lookups); by
    // default no forum post holds any key.
    users = {
      findOne: jest.fn().mockResolvedValue(null),
      query: jest.fn().mockResolvedValue([]),
    };
    // Default: the requester is NOT a participant of any conversation holding
    // the message-image key; individual tests flip `getExists` to true.
    messageQueryBuilder = {
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getExists: jest.fn().mockResolvedValue(false),
    };
    messages = {
      createQueryBuilder: jest.fn().mockReturnValue(messageQueryBuilder),
    };
    response = { redirect: jest.fn(), setHeader: jest.fn(), status: jest.fn() };
    // Default: no persona-scoped key is registered.
    personaImageKeys = {
      findServingRegistration: jest.fn().mockResolvedValue(null),
    };
    // SEC-136: default: no owner-free member avatar key is registered.
    memberStorageKeys = {
      findServingRegistration: jest.fn().mockResolvedValue(null),
    };
    // Default: nobody holds a staff grant.
    grantsByUserId = new Map();
    staffRoles = {
      exists: jest.fn(
        (options: { where: { userId: string; role: string }[] }) =>
          Promise.resolve(
            options.where.some((condition) =>
              (grantsByUserId.get(condition.userId) ?? []).includes(
                condition.role,
              ),
            ),
          ),
      ),
    };
    controller = new FilesController(
      storage as unknown as StorageService,
      users as unknown as Repository<User>,
      messages as unknown as Repository<Message>,
      personaImageKeys as unknown as PersonaImageKeysService,
      staffRoles as unknown as Repository<UserStaffRole>,
      memberStorageKeys as unknown as MemberStorageKeysService,
    );
  });

  // Express 5 / path-to-regexp 8 hand `@Param('key')` back as an ARRAY of
  // decoded path segments for a named wildcard (`*key`), not a joined string —
  // see `files.controller.ts` for the empirical confirmation. Driving tests
  // through a hand-passed string would let every test pass green against a
  // route that 404s on every real request, so this helper reproduces the real
  // router shape.
  const freshSink = () => {
    const sink = Object.assign(new PassThrough(), {
      // `pipeline` detaches listeners from `response.req`, so the stand-in
      // request is an emitter.
      req: Object.assign(new EventEmitter(), { method: 'GET' }),
      setHeader: response.setHeader,
      status: response.status,
      redirect: response.redirect,
    });
    sink.resume();
    return sink;
  };
  const serve = (key: string, user: unknown) =>
    controller.serve(
      key.split('/'),
      user as never,
      freshSink() as unknown as Response,
    );

  // Members-only images: a message image or gathering photo is streamed
  // through the route with no redirect to a bucket URL.
  const expectStreamedWithoutRedirect = (storageKey: string) => {
    expect(storage.openObjectStream).toHaveBeenCalledWith(storageKey);
    expect(response.redirect).not.toHaveBeenCalled();
    expect(storage.createPresignedDownload).not.toHaveBeenCalled();
  };
  const expectImageStreamed = () => {
    expect(storage.openObjectStream).toHaveBeenCalled();
    expect(response.redirect).not.toHaveBeenCalled();
    expect(storage.createPresignedDownload).not.toHaveBeenCalled();
  };

  // Members-only images (2026-12-02): every uploaded kind is served to a
  // signed-in active member alone.
  describe('members-only kinds', () => {
    it.each([
      ['avatars', AVATAR_KEY],
      ['work', WORK_KEY],
      ['story-covers', STORY_COVER_KEY],
    ])(
      'asks a signed-out caller for a session on %s, before any read',
      async (_label, key) => {
        await expect(serve(key, null)).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(users.findOne).not.toHaveBeenCalled();
        expect(users.query).not.toHaveBeenCalled();
        expect(storage.validateImageMagicBytes).not.toHaveBeenCalled();
        expect(storage.createPresignedDownload).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['avatars', AVATAR_KEY],
      ['work', WORK_KEY],
      ['story-covers', STORY_COVER_KEY],
    ])('redirects %s for a signed-in active member', async (_label, key) => {
      await serve(key, OTHER_MEMBER);
      expect(storage.createPresignedDownload).toHaveBeenCalledWith(key, {
        asAttachment: false,
      });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
    });

    it.each([UserStatus.Suspended, UserStatus.Deactivated])(
      'answers a %s account the 404 an unknown key gets, before any read',
      async (status) => {
        await expect(
          serve(AVATAR_KEY, { ...OTHER_MEMBER, status }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(users.findOne).not.toHaveBeenCalled();
        expect(storage.validateImageMagicBytes).not.toHaveBeenCalled();
        expect(storage.createPresignedDownload).not.toHaveBeenCalled();
      },
    );

    it('still serves a suspended member their own upload', async () => {
      await serve(AVATAR_KEY, { ...LOGGED_IN, status: UserStatus.Suspended });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('serves platform staff whatever their own account status', async () => {
      await serve(AVATAR_KEY, {
        ...OTHER_MEMBER,
        status: UserStatus.Suspended,
        role: 'moderator',
      });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });

  describe('gathering photos', () => {
    it('streams the photo to the member who uploaded it, with no redirect', async () => {
      await serve(GATHERING_KEY, LOGGED_IN);
      expectStreamedWithoutRedirect(GATHERING_KEY);
      // A constant name: the object's uuid stays on the server.
      expect(response.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'inline; filename="photo.jpg"',
      );
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-store',
      );
      expect(response.setHeader).toHaveBeenCalledWith(
        'X-Content-Type-Options',
        'nosniff',
      );
    });

    it('rejects an anonymous request', async () => {
      await expect(serve(GATHERING_KEY, null)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('404s for a logged-in member who is not the uploader (IDOR guard)', async () => {
      await expect(serve(GATHERING_KEY, OTHER_MEMBER)).rejects.toThrow(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    // Members-only images: the event album emits `/files/<key>` URLs, so
    // the event's participants load the photo here too. The participant
    // query joins the album row to its event and admits the host, a
    // co-host, or a Going RSVP.
    describe('event participants', () => {
      // The viewer ids the participant query finds for GATHERING_KEY, as if
      // the album row's event had them as host, co-host or Going RSVP.
      let participantIds: string[];

      beforeEach(() => {
        participantIds = [];
        users.query.mockImplementation((sql: string, parameters: unknown[]) =>
          Promise.resolve(
            sql === GATHERING_PHOTO_PARTICIPANT_SQL &&
              parameters[0] === GATHERING_KEY &&
              participantIds.includes(parameters[1] as string)
              ? [{ found: 1 }]
              : [],
          ),
        );
      });

      const participantQueryCalls = () =>
        (users.query.mock.calls as [string, unknown[]][]).filter(
          ([sql]) => sql === GATHERING_PHOTO_PARTICIPANT_SQL,
        );

      it('serves the uploader with no participant query', async () => {
        await serve(GATHERING_KEY, LOGGED_IN);
        expectStreamedWithoutRedirect(GATHERING_KEY);
        expect(participantQueryCalls()).toHaveLength(0);
      });

      it.each([
        ['the host', 'gathering."host_id" = $2'],
        ['a co-host', 'cohost."user_id" = $2'],
        ['a member whose RSVP is Going', `rsvp."status" = 'going'`],
      ])('serves %s', async (_viewerRole, clause) => {
        participantIds = [OTHER_MEMBER.userId];

        await serve(GATHERING_KEY, OTHER_MEMBER);

        expectStreamedWithoutRedirect(GATHERING_KEY);
        expect(response.setHeader).toHaveBeenCalledWith(
          'Cache-Control',
          'private, no-store',
        );
        expect(participantQueryCalls()).toEqual([
          [
            GATHERING_PHOTO_PARTICIPANT_SQL,
            [GATHERING_KEY, OTHER_MEMBER.userId],
          ],
        ]);
        expect(GATHERING_PHOTO_PARTICIPANT_SQL).toContain(clause);
      });

      it('scopes the participant query to the album row that stores the key', () => {
        expect(GATHERING_PHOTO_PARTICIPANT_SQL).toContain(
          'FROM "event_photos" photo',
        );
        expect(GATHERING_PHOTO_PARTICIPANT_SQL).toContain(
          'JOIN "events" gathering ON gathering."id" = photo."event_id"',
        );
        expect(GATHERING_PHOTO_PARTICIPANT_SQL).toContain(
          'photo."storage_key" = $1',
        );
      });

      it('404s a member with no link to the event', async () => {
        participantIds = ['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'];

        await expect(serve(GATHERING_KEY, OTHER_MEMBER)).rejects.toThrow(
          NotFoundException,
        );
        expect(participantQueryCalls()).toHaveLength(1);
        expect(response.redirect).not.toHaveBeenCalled();
      });

      it('404s a member whose RSVP is Maybe, Waitlisted or Cancelled', async () => {
        // The query keeps only a Going RSVP, so a Maybe, Waitlisted or
        // Cancelled row finds nothing.
        expect(GATHERING_PHOTO_PARTICIPANT_SQL).toContain(
          `rsvp."status" = 'going'`,
        );

        await expect(serve(GATHERING_KEY, OTHER_MEMBER)).rejects.toThrow(
          NotFoundException,
        );
        expect(response.redirect).not.toHaveBeenCalled();
      });

      it('404s a key no album row stores for everyone but the uploader', async () => {
        const unlinkedKey = `gathering-photos/${USER_SEGMENT}/aaaaaaaa-1111-4222-8333-444444444444.jpg`;
        participantIds = [OTHER_MEMBER.userId];

        await expect(serve(unlinkedKey, OTHER_MEMBER)).rejects.toThrow(
          NotFoundException,
        );
        expect(participantQueryCalls()).toEqual([
          [GATHERING_PHOTO_PARTICIPANT_SQL, [unlinkedKey, OTHER_MEMBER.userId]],
        ]);

        await serve(unlinkedKey, LOGGED_IN);
        expectStreamedWithoutRedirect(unlinkedKey);
      });
    });
  });

  describe('message images (participant-gated, M7)', () => {
    it('rejects an anonymous request (no longer world-readable by URL)', async () => {
      await expect(serve(MESSAGE_IMAGE_KEY, null)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('streams to a conversation participant, with no redirect', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(true);
      await serve(MESSAGE_IMAGE_KEY, OTHER_MEMBER);
      expectStreamedWithoutRedirect(MESSAGE_IMAGE_KEY);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'inline; filename="photo.jpg"',
      );
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-store',
      );
      // Neither the uploader id nor the object's uuid leaves the server.
      const headerValues = JSON.stringify(response.setHeader.mock.calls);
      expect(headerValues).not.toContain(USER_SEGMENT);
      expect(headerValues).not.toContain(FILE_SEGMENT);
    });

    it('answers a participant whose account is not active the 404', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(true);
      await expect(
        serve(MESSAGE_IMAGE_KEY, {
          ...OTHER_MEMBER,
          status: UserStatus.Suspended,
        }),
      ).rejects.toThrow(NotFoundException);
      expect(messageQueryBuilder.getExists).not.toHaveBeenCalled();
      expect(storage.openObjectStream).not.toHaveBeenCalled();
    });

    it('404s for a logged-in member who participates in no such conversation', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(false);
      await expect(serve(MESSAGE_IMAGE_KEY, OTHER_MEMBER)).rejects.toThrow(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    // The uploader (their id is the key's owner segment) is admitted before the
    // participant query, so an object that outlives its message stays visible,
    // and deletable, to the one member who uploaded it. Everyone else still
    // needs a seat (see the 404 above).
    it('admits the uploader to their own image without a participant seat', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(false);
      await serve(MESSAGE_IMAGE_KEY, LOGGED_IN);
      expect(messages.createQueryBuilder).not.toHaveBeenCalled();
      expectStreamedWithoutRedirect(MESSAGE_IMAGE_KEY);
    });

    it('admits a suspended uploader to their own image too', async () => {
      await serve(MESSAGE_IMAGE_KEY, {
        ...LOGGED_IN,
        status: UserStatus.Suspended,
      });
      expect(messages.createQueryBuilder).not.toHaveBeenCalled();
      expectStreamedWithoutRedirect(MESSAGE_IMAGE_KEY);
    });
  });

  // Task 13f: the asymmetric block rule applies to attachment downloads the
  // same way it applies to every other read of a business mailbox thread. The
  // fake query builder cannot evaluate real SQL, so it cannot itself tell a
  // blocked staff seat from an unblocked one. What these tests confirm is
  // that the participant query now CARRIES the block-aware predicate at all,
  // which pre-task `isMessageAttachmentParticipant` never did.
  describe('message images (asymmetric block rule, Task 13f)', () => {
    it("composes blockedStaffSeatPredicate's EXISTS clause into the participant query", async () => {
      messageQueryBuilder.getExists.mockResolvedValue(true);
      await serve(MESSAGE_IMAGE_KEY, OTHER_MEMBER);
      const andWhereClauses = messageQueryBuilder.andWhere.mock.calls.map(
        (call: unknown[]) => call[0] as string,
      );
      expect(
        andWhereClauses.some((clause) => clause.includes('blocked_staff_seat')),
      ).toBe(true);
    });

    it('negates the predicate, so a blocked staff seat is excluded from the grant', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(true);
      await serve(MESSAGE_IMAGE_KEY, OTHER_MEMBER);
      const andWhereClauses = messageQueryBuilder.andWhere.mock.calls.map(
        (call: unknown[]) => call[0] as string,
      );
      const blockClause = andWhereClauses.find((clause) =>
        clause.includes('blocked_staff_seat'),
      );
      expect(blockClause).toMatch(/^NOT /);
    });
  });

  // SEC-29: a participant who still holds the URL of an attachment a
  // moderator hid or removed is refused, through the same takedown clause
  // the by-message route composes. The fake query builder cannot evaluate
  // SQL, so this confirms the participant query carries the clause.
  describe('message attachments a moderator took down (SEC-29)', () => {
    it('composes the takedown clause into the participant query', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(true);
      await serve(MESSAGE_IMAGE_KEY, OTHER_MEMBER);
      expect(messageQueryBuilder.andWhere).toHaveBeenCalledWith(
        EXPECTED_NOT_MODERATED_CLAUSE,
        { messageSubjectType: 'message' },
      );
    });

    it('refuses with the plain 404 when no unmoderated message grants it', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(false);
      await expect(serve(MESSAGE_IMAGE_KEY, OTHER_MEMBER)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // Task 14a: a staff member who has left a business downloads nothing from
  // its mailbox threads. The participant query runs against a fixture: the
  // stand-in below understands only the clauses it was told about and throws
  // on any other, and it answers the exclusion clause through its in-memory
  // twin (`isSeatExcludedFromMailbox`), limited to direct threads as the
  // SQL is, so the fixture follows the shared rule.
  describe('message attachments of a business mailbox thread (departed staff, Task 14a)', () => {
    const MAILBOX_THREAD = 'mailbox-thread';
    const GROUP_THREAD = 'group-thread';
    const CUSTOMER = 'aaaaaaaa-0000-4000-8000-000000000001';
    const DEPARTED_STAFF = 'aaaaaaaa-0000-4000-8000-000000000002';
    const COLLEAGUE = 'aaaaaaaa-0000-4000-8000-000000000003';
    const GROUP_LEAVER = 'aaaaaaaa-0000-4000-8000-000000000004';
    const MAILBOX_IDENTITY = 'mailbox-identity';
    const GROUP_IMAGE_KEY = `message-images/${USER_SEGMENT}/bbbbbbbb-0000-4000-8000-000000000000.jpg`;
    const LEFT_AT = new Date('2026-09-20T12:00:00.000Z');
    const EXPECTED_EXCLUSION_CLAUSE = `NOT ${seatExcludedFromMailboxPredicate('message.conversation_id', ':userId')}`;

    const identityKindById = new Map<string, IdentityKind>([
      [MAILBOX_IDENTITY, IdentityKind.Listing],
      [`${CUSTOMER}-identity`, IdentityKind.Profile],
      [`${GROUP_LEAVER}-identity`, IdentityKind.Profile],
      [`${COLLEAGUE}-identity`, IdentityKind.Profile],
    ]);
    const groupThreadIds = new Set([GROUP_THREAD]);
    // ENG-401: a group photo posted after the leaver's `leftAt`.
    const POST_LEAVE_GROUP_IMAGE_KEY = `message-images/${USER_SEGMENT}/bbbbbbbb-0000-4000-8000-000000000001.jpg`;
    const attachments = [
      {
        conversationId: MAILBOX_THREAD,
        url: MESSAGE_IMAGE_KEY,
        createdAt: new Date('2026-09-20T11:00:00.000Z'),
      },
      {
        conversationId: GROUP_THREAD,
        url: GROUP_IMAGE_KEY,
        createdAt: new Date('2026-09-20T11:00:00.000Z'),
      },
      {
        conversationId: GROUP_THREAD,
        url: POST_LEAVE_GROUP_IMAGE_KEY,
        createdAt: new Date('2026-09-20T13:00:00.000Z'),
      },
    ];
    let seats: ConversationParticipant[];

    function fixtureSeat(
      conversationId: string,
      userId: string,
      identityId: string,
      leftAt: Date | null = null,
    ): ConversationParticipant {
      return {
        conversationId,
        userId,
        identityId,
        leftAt,
      } as unknown as ConversationParticipant;
    }

    function isExcluded(ownSeat: ConversationParticipant): boolean {
      if (groupThreadIds.has(ownSeat.conversationId)) {
        return false;
      }
      return isSeatExcludedFromMailbox(
        ownSeat,
        describeDirectThreadSeats(
          ownSeat.identityId,
          seats.filter(
            (seat) =>
              seat.conversationId === ownSeat.conversationId &&
              seat !== ownSeat,
          ),
          identityKindById,
        ),
        new Set<string>(),
        NO_MAILBOX_IDENTITY_BLOCKS,
      );
    }

    beforeEach(() => {
      seats = [
        fixtureSeat(MAILBOX_THREAD, CUSTOMER, `${CUSTOMER}-identity`),
        fixtureSeat(MAILBOX_THREAD, DEPARTED_STAFF, MAILBOX_IDENTITY, LEFT_AT),
        fixtureSeat(MAILBOX_THREAD, COLLEAGUE, MAILBOX_IDENTITY),
        fixtureSeat(
          GROUP_THREAD,
          GROUP_LEAVER,
          `${GROUP_LEAVER}-identity`,
          LEFT_AT,
        ),
        fixtureSeat(GROUP_THREAD, COLLEAGUE, `${COLLEAGUE}-identity`),
      ];
      const parameters: Record<string, unknown> = {};
      const clauses: string[] = [];
      const record = (clause: string, clauseParameters?: object) => {
        clauses.push(clause);
        Object.assign(parameters, clauseParameters);
        return messageQueryBuilder;
      };
      messageQueryBuilder.innerJoin.mockImplementation(
        (
          _table: string,
          _alias: string,
          _condition: string,
          joinParameters?: object,
        ) => {
          Object.assign(parameters, joinParameters);
          return messageQueryBuilder;
        },
      );
      messageQueryBuilder.where.mockImplementation(record);
      messageQueryBuilder.andWhere.mockImplementation(record);
      messageQueryBuilder.getExists.mockImplementation(() => {
        const userId = parameters.userId as string;
        const attachmentForms = parameters.attachmentForms as string[];
        let rows = attachments.flatMap((attachment) =>
          seats
            .filter(
              (seat) =>
                seat.conversationId === attachment.conversationId &&
                seat.userId === userId,
            )
            .map((seat) => ({ attachment, seat })),
        );
        for (const clause of clauses) {
          if (
            clause === "message.attachment ->> 'url' IN (:...attachmentForms)"
          ) {
            rows = rows.filter(({ attachment }) =>
              attachmentForms.includes(attachment.url),
            );
          } else if (
            clause === 'message.deletedAt IS NULL' ||
            clause === 'message.attachment IS NOT NULL'
          ) {
            continue;
          } else if (clause === EXPECTED_EXCLUSION_CLAUSE) {
            rows = rows.filter(({ seat }) => !isExcluded(seat));
          } else if (clause === EXPECTED_LEFT_AT_CEILING_CLAUSE) {
            rows = rows.filter(
              ({ attachment, seat }) =>
                seat.leftAt == null || attachment.createdAt <= seat.leftAt,
            );
          } else if (clause === EXPECTED_HISTORY_FLOOR_CLAUSE) {
            // Task 13h: no seat in this fixture holds a history floor.
            rows = rows.filter(({ seat }) => seat.historyFloorAt == null);
          } else if (clause === EXPECTED_JOIN_FLOOR_CLAUSE) {
            rows = rows.filter(
              ({ attachment, seat }) =>
                !isCoveredByGroupJoinHistoryFloor(attachment.createdAt, {
                  historyFloorAt: seat.historyFloorAt,
                  isGroupConversation: groupThreadIds.has(seat.conversationId),
                }),
            );
          } else if (clause === EXPECTED_NOT_MODERATED_CLAUSE) {
            // SEC-29: no message in this fixture carries a takedown.
            continue;
          } else {
            throw new Error(`Unrecognised participant clause: ${clause}`);
          }
        }
        return Promise.resolve(rows.length > 0);
      });
    });

    it('refuses the departed staff member', async () => {
      await expect(
        serve(MESSAGE_IMAGE_KEY, activeMember(DEPARTED_STAFF)),
      ).rejects.toThrow(NotFoundException);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('serves the live colleague and the customer', async () => {
      await serve(MESSAGE_IMAGE_KEY, activeMember(COLLEAGUE));
      await serve(MESSAGE_IMAGE_KEY, activeMember(CUSTOMER));

      expect(storage.openObjectStream).toHaveBeenCalledTimes(2);
    });

    it('still serves a member who left a group what was posted there before they left', async () => {
      await serve(GROUP_IMAGE_KEY, activeMember(GROUP_LEAVER));

      expectImageStreamed();
    });

    // ENG-401: history, the inbox preview and unread counts all stop at the
    // moment a member left, so the bytes of a later post stay out of reach.
    it('refuses a member who left a group a photo posted after they left, and serves it to a current member', async () => {
      await expect(
        serve(POST_LEAVE_GROUP_IMAGE_KEY, activeMember(GROUP_LEAVER)),
      ).rejects.toThrow(NotFoundException);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();

      await serve(POST_LEAVE_GROUP_IMAGE_KEY, activeMember(COLLEAGUE));

      expectImageStreamed();
      expect(
        messageQueryBuilder.andWhere.mock.calls.map(
          (call: unknown[]) => call[0] as string,
        ),
      ).toContain(EXPECTED_LEFT_AT_CEILING_CLAUSE);
    });

    it('serves the staff member again once they are seated again', async () => {
      const departedSeat = seats.find(
        (seat) =>
          seat.conversationId === MAILBOX_THREAD &&
          seat.userId === DEPARTED_STAFF,
      )!;
      departedSeat.leftAt = null;

      await serve(MESSAGE_IMAGE_KEY, activeMember(DEPARTED_STAFF));

      expectImageStreamed();
    });

    it('carries the shared exclusion rule, block and departure together, in the participant query', async () => {
      await serve(MESSAGE_IMAGE_KEY, activeMember(COLLEAGUE));

      expect(
        messageQueryBuilder.andWhere.mock.calls.map(
          (call: unknown[]) => call[0] as string,
        ),
      ).toContain(EXPECTED_EXCLUSION_CLAUSE);
    });
  });

  // Task 13h: a mailbox staff seat's history floor (`history_floor_at`)
  // reaches the bytes. A co-manager seated in a moved business thread holds
  // a floor at its first enquiry, so the owner's and the customer's earlier
  // private attachments are refused exactly as a non-participant is, and
  // later ones are served. Fix round 1: a "clear chat" on a seat that speaks
  // for the member themself keeps its downloads. Mailbox decisions, task 1:
  // so does a staff member's own "clear chat", which writes `cleared_at`
  // alone. The stand-in answers the floor clause through its in-memory twin
  // (`isCoveredByMailboxStaffFloor`) and throws on any clause it does not
  // know.
  describe('message attachments below a history floor (Task 13h)', () => {
    const MOVED_THREAD = 'moved-thread';
    const PERSONAL_THREAD = 'personal-thread';
    const LISTING_IDENTITY = 'listing-identity';
    const CUSTOMER_IDENTITY = 'customer-identity';
    const FRIEND_IDENTITY = 'friend-identity';
    const OWNER = 'cccccccc-0000-4000-8000-000000000001';
    const CUSTOMER = 'cccccccc-0000-4000-8000-000000000002';
    const CO_MANAGER = 'cccccccc-0000-4000-8000-000000000003';
    const FRIEND = 'cccccccc-0000-4000-8000-000000000004';
    const HISTORY_FLOOR = new Date('2026-09-10T12:00:00.000Z');
    const PRE_FLOOR_IMAGE_KEY = `message-images/${OWNER}/dddddddd-0000-4000-8000-000000000001.jpg`;
    const PRE_FLOOR_DOCUMENT_KEY = `message-documents/${CUSTOMER}/dddddddd-0000-4000-8000-000000000002.pdf`;
    const POST_FLOOR_IMAGE_KEY = `message-images/${CUSTOMER}/dddddddd-0000-4000-8000-000000000003.jpg`;
    const PERSONAL_CLEARED_IMAGE_KEY = `message-images/${CUSTOMER}/dddddddd-0000-4000-8000-000000000004.jpg`;
    const identityKindById = new Map<string, IdentityKind>([
      [LISTING_IDENTITY, IdentityKind.Listing],
      [CUSTOMER_IDENTITY, IdentityKind.Profile],
      [FRIEND_IDENTITY, IdentityKind.Profile],
    ]);
    const attachments = [
      {
        conversationId: MOVED_THREAD,
        url: PRE_FLOOR_IMAGE_KEY,
        createdAt: new Date('2026-09-10T11:00:00.000Z'),
      },
      {
        conversationId: MOVED_THREAD,
        url: PRE_FLOOR_DOCUMENT_KEY,
        createdAt: new Date('2026-09-10T11:30:00.000Z'),
      },
      {
        conversationId: MOVED_THREAD,
        url: POST_FLOOR_IMAGE_KEY,
        createdAt: new Date('2026-09-10T13:00:00.000Z'),
      },
      {
        conversationId: PERSONAL_THREAD,
        url: PERSONAL_CLEARED_IMAGE_KEY,
        createdAt: new Date('2026-09-10T11:00:00.000Z'),
      },
    ];
    let seats: Array<{
      conversationId: string;
      userId: string;
      identityId: string;
      clearedAt: Date | null;
      historyFloorAt: Date | null;
    }>;

    beforeEach(() => {
      seats = [
        {
          conversationId: MOVED_THREAD,
          userId: OWNER,
          identityId: LISTING_IDENTITY,
          clearedAt: null,
          historyFloorAt: null,
        },
        {
          conversationId: MOVED_THREAD,
          userId: CUSTOMER,
          identityId: CUSTOMER_IDENTITY,
          clearedAt: null,
          historyFloorAt: null,
        },
        {
          conversationId: MOVED_THREAD,
          userId: CO_MANAGER,
          identityId: LISTING_IDENTITY,
          clearedAt: HISTORY_FLOOR,
          historyFloorAt: HISTORY_FLOOR,
        },
        // A personal thread whose friend cleared the chat at the same
        // instant: a seat that speaks for the member themself.
        {
          conversationId: PERSONAL_THREAD,
          userId: CUSTOMER,
          identityId: CUSTOMER_IDENTITY,
          clearedAt: null,
          historyFloorAt: null,
        },
        {
          conversationId: PERSONAL_THREAD,
          userId: FRIEND,
          identityId: FRIEND_IDENTITY,
          clearedAt: HISTORY_FLOOR,
          historyFloorAt: null,
        },
      ];
      const parameters: Record<string, unknown> = {};
      const clauses: string[] = [];
      const record = (clause: string, clauseParameters?: object) => {
        clauses.push(clause);
        Object.assign(parameters, clauseParameters);
        return messageQueryBuilder;
      };
      messageQueryBuilder.innerJoin.mockImplementation(
        (
          _table: string,
          _alias: string,
          _condition: string,
          joinParameters?: object,
        ) => {
          Object.assign(parameters, joinParameters);
          return messageQueryBuilder;
        },
      );
      messageQueryBuilder.where.mockImplementation(record);
      messageQueryBuilder.andWhere.mockImplementation(record);
      messageQueryBuilder.getExists.mockImplementation(() => {
        const userId = parameters.userId as string;
        const attachmentForms = parameters.attachmentForms as string[];
        let rows = attachments.flatMap((attachment) =>
          seats
            .filter(
              (seat) =>
                seat.conversationId === attachment.conversationId &&
                seat.userId === userId,
            )
            .map((seat) => ({ attachment, seat })),
        );
        for (const clause of clauses) {
          if (
            clause === "message.attachment ->> 'url' IN (:...attachmentForms)"
          ) {
            rows = rows.filter(({ attachment }) =>
              attachmentForms.includes(attachment.url),
            );
          } else if (
            clause === 'message.deletedAt IS NULL' ||
            clause === 'message.attachment IS NOT NULL' ||
            // No block or departure in this fixture.
            clause ===
              `NOT ${seatExcludedFromMailboxPredicate('message.conversation_id', ':userId')}` ||
            // No seat in this fixture has left its conversation.
            clause === EXPECTED_LEFT_AT_CEILING_CLAUSE
          ) {
            continue;
          } else if (clause === EXPECTED_HISTORY_FLOOR_CLAUSE) {
            rows = rows.filter(
              ({ attachment, seat }) =>
                !isCoveredByMailboxStaffFloor(attachment.createdAt, {
                  historyFloorAt: seat.historyFloorAt,
                  identityKind: identityKindById.get(seat.identityId),
                  isGroupConversation: false,
                  isOfficialConversation: false,
                }),
            );
          } else if (clause === EXPECTED_JOIN_FLOOR_CLAUSE) {
            // PRD-400: both threads here are direct, so no join floor applies.
            rows = rows.filter(
              ({ attachment, seat }) =>
                !isCoveredByGroupJoinHistoryFloor(attachment.createdAt, {
                  historyFloorAt: seat.historyFloorAt,
                  isGroupConversation: false,
                }),
            );
          } else if (clause === EXPECTED_NOT_MODERATED_CLAUSE) {
            // SEC-29: no message in this fixture carries a takedown.
            continue;
          } else {
            throw new Error(`Unrecognised participant clause: ${clause}`);
          }
        }
        return Promise.resolve(rows.length > 0);
      });
    });

    it("refuses a co-manager the owner's photo from before their floor, as a non-participant is refused", async () => {
      await expect(
        serve(PRE_FLOOR_IMAGE_KEY, activeMember(CO_MANAGER)),
      ).rejects.toThrow(NotFoundException);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it("refuses a co-manager the customer's document from before their floor", async () => {
      await expect(
        serve(PRE_FLOOR_DOCUMENT_KEY, activeMember(CO_MANAGER)),
      ).rejects.toThrow(NotFoundException);
      expect(storage.openObjectStream).not.toHaveBeenCalled();
    });

    it('serves the co-manager a photo from after their floor', async () => {
      await serve(POST_FLOOR_IMAGE_KEY, activeMember(CO_MANAGER));

      expectImageStreamed();
    });

    it('serves the pre-floor photo to the customer, who holds no floor', async () => {
      await serve(PRE_FLOOR_IMAGE_KEY, activeMember(CUSTOMER));

      expectImageStreamed();
    });

    it('still serves the customer the pre-floor photo after the customer cleared the mailbox thread', async () => {
      seats.find(
        (seat) =>
          seat.conversationId === MOVED_THREAD && seat.userId === CUSTOMER,
      )!.clearedAt = HISTORY_FLOOR;

      await serve(PRE_FLOOR_IMAGE_KEY, activeMember(CUSTOMER));

      expectImageStreamed();
    });

    it("serves a co-manager with no history floor the owner's photo their own clear chat covers", async () => {
      const coManagerSeat = seats.find(
        (seat) =>
          seat.conversationId === MOVED_THREAD && seat.userId === CO_MANAGER,
      )!;
      coManagerSeat.historyFloorAt = null;
      coManagerSeat.clearedAt = HISTORY_FLOOR;

      await serve(PRE_FLOOR_IMAGE_KEY, activeMember(CO_MANAGER));

      expectImageStreamed();
    });

    it('still serves a personal-thread member the photo they cleared, as before this task', async () => {
      await serve(PERSONAL_CLEARED_IMAGE_KEY, activeMember(FRIEND));

      expectImageStreamed();
    });

    it('carries the staff-scoped floor as an inclusive comparison in SQL on the requester seat', async () => {
      await serve(POST_FLOOR_IMAGE_KEY, activeMember(CO_MANAGER));

      const clauses = messageQueryBuilder.andWhere.mock.calls.map(
        (call: unknown[]) => call[0] as string,
      );
      expect(clauses).toContain(EXPECTED_HISTORY_FLOOR_CLAUSE);
      expect(EXPECTED_HISTORY_FLOOR_CLAUSE).toContain(
        'message.created_at <= participant.history_floor_at',
      );
      expect(EXPECTED_HISTORY_FLOOR_CLAUSE).not.toContain('cleared_at');
      expect(EXPECTED_HISTORY_FLOOR_CLAUSE).toContain(
        `"floor_staff_identity"."kind" <> 'profile'`,
      );
    });
  });

  // PRD-400: a member who took a seat in an existing group reads it from the
  // moment they joined, and the bytes follow the history. A photo or document
  // posted at or before the seat's join floor (`history_floor_at` on a group
  // seat) is refused exactly as a non-participant is, and a later one is
  // served. A "clear chat" writes `cleared_at` alone, so it keeps its access.
  // The stand-in answers the join floor clause through its in-memory twin
  // (`isCoveredByGroupJoinHistoryFloor`) and throws on any clause it does not
  // know.
  describe('message attachments below a group join floor (PRD-400)', () => {
    // The uploader of every attachment below. The key route admits an
    // uploader before the participant query, so the seats under test are
    // other members'.
    const UPLOADER = 'eeeeeeee-0000-4000-8000-000000000001';
    const FOUNDER = 'eeeeeeee-0000-4000-8000-000000000002';
    const LATE_JOINER = 'eeeeeeee-0000-4000-8000-000000000003';
    const JOIN_FLOOR = new Date('2026-09-15T12:00:00.000Z');
    const LATER_CLEAR = new Date('2026-09-15T15:00:00.000Z');
    const PRE_JOIN_IMAGE_KEY = `message-images/${UPLOADER}/ffffffff-0000-4000-8000-000000000001.jpg`;
    const PRE_JOIN_DOCUMENT_KEY = `message-documents/${UPLOADER}/ffffffff-0000-4000-8000-000000000002.pdf`;
    const POST_JOIN_IMAGE_KEY = `message-images/${UPLOADER}/ffffffff-0000-4000-8000-000000000003.jpg`;
    const attachments = [
      {
        url: PRE_JOIN_IMAGE_KEY,
        createdAt: new Date('2026-09-15T11:00:00.000Z'),
      },
      {
        url: PRE_JOIN_DOCUMENT_KEY,
        createdAt: new Date('2026-09-15T11:30:00.000Z'),
      },
      {
        url: POST_JOIN_IMAGE_KEY,
        createdAt: new Date('2026-09-15T13:00:00.000Z'),
      },
    ];
    let seats: Array<{
      userId: string;
      clearedAt: Date | null;
      historyFloorAt: Date | null;
    }>;

    function seatOf(userId: string) {
      return seats.find((seat) => seat.userId === userId)!;
    }

    beforeEach(() => {
      seats = [
        // Seated when the group was created: no join floor.
        { userId: UPLOADER, clearedAt: null, historyFloorAt: null },
        { userId: FOUNDER, clearedAt: null, historyFloorAt: null },
        // Seated later: the join floor sits in both columns.
        {
          userId: LATE_JOINER,
          clearedAt: JOIN_FLOOR,
          historyFloorAt: JOIN_FLOOR,
        },
      ];
      const parameters: Record<string, unknown> = {};
      const clauses: string[] = [];
      const record = (clause: string, clauseParameters?: object) => {
        clauses.push(clause);
        Object.assign(parameters, clauseParameters);
        return messageQueryBuilder;
      };
      messageQueryBuilder.innerJoin.mockImplementation(
        (
          _table: string,
          _alias: string,
          _condition: string,
          joinParameters?: object,
        ) => {
          Object.assign(parameters, joinParameters);
          return messageQueryBuilder;
        },
      );
      messageQueryBuilder.where.mockImplementation(record);
      messageQueryBuilder.andWhere.mockImplementation(record);
      messageQueryBuilder.getExists.mockImplementation(() => {
        const userId = parameters.userId as string;
        const attachmentForms = parameters.attachmentForms as string[];
        let rows = attachments.flatMap((attachment) =>
          seats
            .filter((seat) => seat.userId === userId)
            .map((seat) => ({ attachment, seat })),
        );
        for (const clause of clauses) {
          if (
            clause === "message.attachment ->> 'url' IN (:...attachmentForms)"
          ) {
            rows = rows.filter(({ attachment }) =>
              attachmentForms.includes(attachment.url),
            );
          } else if (
            clause === 'message.deletedAt IS NULL' ||
            clause === 'message.attachment IS NOT NULL' ||
            // Groups are outside the mailbox seat rules.
            clause ===
              `NOT ${seatExcludedFromMailboxPredicate('message.conversation_id', ':userId')}` ||
            // No seat in this fixture has left the group.
            clause === EXPECTED_LEFT_AT_CEILING_CLAUSE
          ) {
            continue;
          } else if (clause === EXPECTED_HISTORY_FLOOR_CLAUSE) {
            rows = rows.filter(
              ({ attachment, seat }) =>
                !isCoveredByMailboxStaffFloor(attachment.createdAt, {
                  historyFloorAt: seat.historyFloorAt,
                  identityKind: IdentityKind.Profile,
                  isGroupConversation: true,
                  isOfficialConversation: false,
                }),
            );
          } else if (clause === EXPECTED_JOIN_FLOOR_CLAUSE) {
            rows = rows.filter(
              ({ attachment, seat }) =>
                !isCoveredByGroupJoinHistoryFloor(attachment.createdAt, {
                  historyFloorAt: seat.historyFloorAt,
                  isGroupConversation: true,
                }),
            );
          } else if (clause === EXPECTED_NOT_MODERATED_CLAUSE) {
            // SEC-29: no message in this fixture carries a takedown.
            continue;
          } else {
            throw new Error(`Unrecognised participant clause: ${clause}`);
          }
        }
        return Promise.resolve(rows.length > 0);
      });
    });

    it('refuses a late joiner a photo posted before they joined, as a non-participant is refused', async () => {
      await expect(
        serve(PRE_JOIN_IMAGE_KEY, activeMember(LATE_JOINER)),
      ).rejects.toThrow(NotFoundException);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('refuses a late joiner a document posted before they joined', async () => {
      await expect(
        serve(PRE_JOIN_DOCUMENT_KEY, activeMember(LATE_JOINER)),
      ).rejects.toThrow(NotFoundException);
      expect(storage.openObjectStream).not.toHaveBeenCalled();
    });

    it('serves the late joiner a photo posted after they joined', async () => {
      await serve(POST_JOIN_IMAGE_KEY, activeMember(LATE_JOINER));

      expectImageStreamed();
    });

    it('serves the pre-join photo to a member seated when the group began', async () => {
      await serve(PRE_JOIN_IMAGE_KEY, activeMember(FOUNDER));

      expectImageStreamed();
    });

    it('still serves a founding member who cleared the chat the photo the clear covers', async () => {
      seatOf(FOUNDER).clearedAt = LATER_CLEAR;

      await serve(PRE_JOIN_IMAGE_KEY, activeMember(FOUNDER));

      expectImageStreamed();
    });

    it('keeps the join floor in place after the late joiner clears the chat, and serves what came after it', async () => {
      seatOf(LATE_JOINER).clearedAt = LATER_CLEAR;

      await expect(
        serve(PRE_JOIN_IMAGE_KEY, activeMember(LATE_JOINER)),
      ).rejects.toThrow(NotFoundException);
      await serve(POST_JOIN_IMAGE_KEY, activeMember(LATE_JOINER));

      expectImageStreamed();
    });

    it('carries the group-scoped join floor as an inclusive comparison in SQL on the requester seat', async () => {
      await serve(POST_JOIN_IMAGE_KEY, activeMember(LATE_JOINER));

      const clauses = messageQueryBuilder.andWhere.mock.calls.map(
        (call: unknown[]) => call[0] as string,
      );
      expect(clauses).toContain(EXPECTED_JOIN_FLOOR_CLAUSE);
      expect(EXPECTED_JOIN_FLOOR_CLAUSE).toContain(
        'message.created_at <= participant.history_floor_at',
      );
      expect(EXPECTED_JOIN_FLOOR_CLAUSE).toContain(
        '"join_floor_group"."id" = participant.conversation_id',
      );
      expect(EXPECTED_JOIN_FLOOR_CLAUSE).not.toContain('cleared_at');
    });
  });

  // PRD-226: a document attachment gets the IDENTICAL participant-scoped
  // treatment as a message image (M7) — never a weaker one, since a document
  // is more sensitive than a photo, not less. Same fixture shape as the
  // "message images" suite above, just against the `message-document` kind.
  describe('message documents (participant-gated, PRD-226)', () => {
    it('rejects an anonymous request', async () => {
      await expect(serve(MESSAGE_DOCUMENT_KEY, null)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    // PRD-369: a document is streamed through the backend with download-only
    // headers and never redirected to a presigned URL.
    it('streams to a conversation participant as a sandboxed attachment', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(true);
      // `pipeline` detaches its listeners from `response.req` on finish, so the
      // stand-in request is an emitter, as Express's IncomingMessage is.
      const sink = Object.assign(new PassThrough(), {
        req: Object.assign(new EventEmitter(), { method: 'GET' }),
        setHeader: jest.fn(),
        status: jest.fn(),
      });
      sink.status.mockReturnValue(sink);
      sink.resume();
      await controller.serve(
        MESSAGE_DOCUMENT_KEY.split('/'),
        OTHER_MEMBER as never,
        sink as unknown as Response,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
      expect(storage.openObjectStream).toHaveBeenCalledWith(
        MESSAGE_DOCUMENT_KEY,
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        expect.stringMatching(/^attachment; /),
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Content-Security-Policy',
        "sandbox; default-src 'none'",
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'X-Content-Type-Options',
        'nosniff',
      );
    });

    it('404s for a logged-in member who participates in no such conversation', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(false);
      await expect(serve(MESSAGE_DOCUMENT_KEY, OTHER_MEMBER)).rejects.toThrow(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('admits the uploader to their own document without a participant seat', async () => {
      messageQueryBuilder.getExists.mockResolvedValue(false);
      const sink = Object.assign(new PassThrough(), {
        req: Object.assign(new EventEmitter(), { method: 'GET' }),
        setHeader: jest.fn(),
        status: jest.fn(),
      });
      sink.status.mockReturnValue(sink);
      sink.resume();
      await controller.serve(
        MESSAGE_DOCUMENT_KEY.split('/'),
        LOGGED_IN as never,
        sink as unknown as Response,
      );
      // The only query is the cosmetic display-name lookup; the participant
      // check never runs for the uploader.
      expect(messageQueryBuilder.getExists).not.toHaveBeenCalled();
      expect(storage.openObjectStream).toHaveBeenCalledWith(
        MESSAGE_DOCUMENT_KEY,
      );
    });
  });

  describe('content-type validation (magic bytes, M2)', () => {
    it('404s when the stored bytes do not match the declared image type', async () => {
      storage.validateImageMagicBytes.mockResolvedValue('mismatch');
      await expect(serve(AVATAR_KEY, LOGGED_IN)).rejects.toThrow(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('serves (fail-open) when validation is indeterminate (transient read error)', async () => {
      storage.validateImageMagicBytes.mockResolvedValue('indeterminate');
      await serve(AVATAR_KEY, LOGGED_IN);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('memoises a passing key so it is only validated once per process', async () => {
      await serve(AVATAR_KEY, LOGGED_IN);
      await serve(AVATAR_KEY, LOGGED_IN);
      expect(storage.validateImageMagicBytes).toHaveBeenCalledTimes(1);
    });

    it('sets X-Content-Type-Options: nosniff on the redirect (L12)', async () => {
      await serve(AVATAR_KEY, LOGGED_IN);
      expect(response.setHeader).toHaveBeenCalledWith(
        'X-Content-Type-Options',
        'nosniff',
      );
    });
  });

  describe('invalid keys', () => {
    it.each([
      ['an unknown prefix', `secrets/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`],
      ['a traversal attempt', 'avatars/../../etc/passwd'],
      ['a disallowed extension', `avatars/${USER_SEGMENT}/${FILE_SEGMENT}.svg`],
      ['an empty key', ''],
    ])('404s on %s even with a session', async (_label, key) => {
      await expect(serve(key, LOGGED_IN)).rejects.toThrow(NotFoundException);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('404s a bad key signed out too, so the route never reveals which keys exist', async () => {
      await expect(serve('secrets/a/b.jpg', null)).rejects.toThrow(
        NotFoundException,
      );
      await expect(
        serve(`avatars/${USER_SEGMENT}/${FILE_SEGMENT}.svg`, null),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('router param shape', () => {
    it('joins an array param — the real Express 5 / path-to-regexp 8 shape — and resolves', async () => {
      await controller.serve(
        AVATAR_KEY.split('/'),
        LOGGED_IN as never,
        response as unknown as Response,
      );
      expect(storage.createPresignedDownload).toHaveBeenCalledWith(AVATAR_KEY, {
        asAttachment: false,
      });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('still resolves when handed a single string param (defensive)', async () => {
      await controller.serve(
        AVATAR_KEY,
        LOGGED_IN as never,
        response as unknown as Response,
      );
      expect(storage.createPresignedDownload).toHaveBeenCalledWith(AVATAR_KEY, {
        asAttachment: false,
      });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('signs an attachment disposition when ?download=1 is passed', async () => {
      await controller.serve(
        AVATAR_KEY,
        LOGGED_IN as never,
        response as unknown as Response,
        '1',
      );
      expect(storage.createPresignedDownload).toHaveBeenCalledWith(AVATAR_KEY, {
        asAttachment: true,
      });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });

  describe('caching', () => {
    it('allows private browser caching for the kinds every active member reads, matching the presign TTL', async () => {
      await serve(AVATAR_KEY, OTHER_MEMBER);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
      expect(response.setHeader).not.toHaveBeenCalledWith(
        'CDN-Cache-Control',
        expect.anything(),
      );
    });

    it('keeps a signed-out-readable copy in the browser cache alone', async () => {
      users.query.mockResolvedValueOnce([{ found: 1 }]);
      await serve(`studio-landing/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`, null);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
      expect(response.setHeader).not.toHaveBeenCalledWith(
        'Cache-Control',
        expect.stringContaining('public'),
      );
    });

    it('forbids all caching for a streamed gathering photo', async () => {
      await serve(GATHERING_KEY, LOGGED_IN);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-store',
      );
    });
  });

  // T17: an unlinked persona's images live under `persona/<uuid>/<uuid><ext>`,
  // which names nobody; the registry row stands in for the owner segment.
  describe('persona-scoped keys', () => {
    const PERSONA_KEY = `persona/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;

    it('asks a signed-out caller for a session before the registry read', async () => {
      personaImageKeys.findServingRegistration.mockResolvedValue({
        uploadedById: USER_SEGMENT,
        uploaderStatus: 'active',
      });

      await expect(serve(PERSONA_KEY, null)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(personaImageKeys.findServingRegistration).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('redirects a registered key for an active member, from one registry read', async () => {
      personaImageKeys.findServingRegistration.mockResolvedValue({
        uploadedById: USER_SEGMENT,
        uploaderStatus: 'active',
      });

      await serve(PERSONA_KEY, OTHER_MEMBER);

      expect(personaImageKeys.findServingRegistration).toHaveBeenCalledWith(
        PERSONA_KEY,
      );
      expect(users.findOne).not.toHaveBeenCalled();
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('serves a suspended uploader their own persona image and 404s other accounts that are not active', async () => {
      personaImageKeys.findServingRegistration.mockResolvedValue({
        uploadedById: USER_SEGMENT,
        uploaderStatus: 'suspended',
      });

      await serve(PERSONA_KEY, { ...LOGGED_IN, status: UserStatus.Suspended });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);

      personaImageKeys.findServingRegistration.mockResolvedValue({
        uploadedById: USER_SEGMENT,
        uploaderStatus: 'active',
      });
      await expect(
        serve(PERSONA_KEY, {
          ...OTHER_MEMBER,
          status: UserStatus.Deactivated,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('404s a key no persona holds', async () => {
      await expect(serve(PERSONA_KEY, LOGGED_IN)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it("404s to other members while the key's uploader is suspended", async () => {
      personaImageKeys.findServingRegistration.mockResolvedValue({
        uploadedById: USER_SEGMENT,
        uploaderStatus: 'suspended',
      });

      await expect(serve(PERSONA_KEY, OTHER_MEMBER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('still serves the suspended uploader their own image', async () => {
      personaImageKeys.findServingRegistration.mockResolvedValue({
        uploadedById: USER_SEGMENT,
        uploaderStatus: 'suspended',
      });

      await serve(PERSONA_KEY, LOGGED_IN);

      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });

  // SEC-136: a new member avatar lives under `member-avatars/<uuid>/<uuid>`,
  // which names nobody; its `member_storage_keys` row stands in for the
  // owner segment.
  describe('owner-free member avatar keys', () => {
    const MEMBER_AVATAR_KEY = `member-avatars/${FILE_SEGMENT}/${FILE_SEGMENT}.jpg`;

    it('asks a signed-out caller for a session before the registry read', async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: USER_SEGMENT,
        ownerStatus: 'active',
      });

      await expect(serve(MEMBER_AVATAR_KEY, null)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );

      expect(memberStorageKeys.findServingRegistration).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('redirects a registered key for an active member, from one registry read', async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: USER_SEGMENT,
        ownerStatus: 'active',
      });

      await serve(MEMBER_AVATAR_KEY, OTHER_MEMBER);

      expect(memberStorageKeys.findServingRegistration).toHaveBeenCalledWith(
        MEMBER_AVATAR_KEY,
      );
      expect(users.findOne).not.toHaveBeenCalled();
      expect(personaImageKeys.findServingRegistration).not.toHaveBeenCalled();
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        expect.stringContaining('max-age='),
      );
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('404s a key no row names', async () => {
      await expect(serve(MEMBER_AVATAR_KEY, LOGGED_IN)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.validateImageMagicBytes).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it("404s to other members while the key's owner is suspended", async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: USER_SEGMENT,
        ownerStatus: 'suspended',
      });

      await expect(
        serve(MEMBER_AVATAR_KEY, OTHER_MEMBER),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(serve(MEMBER_AVATAR_KEY, null)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    });

    it('still serves the suspended owner their own avatar, as the registry row names them', async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: USER_SEGMENT,
        ownerStatus: 'suspended',
      });

      // The key names nobody, so only the registry row can say whose it is.
      await serve(MEMBER_AVATAR_KEY, {
        ...LOGGED_IN,
        status: UserStatus.Suspended,
      });

      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('404s an account that is not active and does not own the avatar', async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: USER_SEGMENT,
        ownerStatus: 'active',
      });

      await expect(
        serve(MEMBER_AVATAR_KEY, {
          ...OTHER_MEMBER,
          status: UserStatus.Deactivated,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it("serves staff a suspended owner's avatar", async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: USER_SEGMENT,
        ownerStatus: 'suspended',
      });

      await serve(MEMBER_AVATAR_KEY, {
        ...OTHER_MEMBER,
        role: 'moderator',
      });

      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('serves a key whose owner was erased', async () => {
      memberStorageKeys.findServingRegistration.mockResolvedValue({
        userId: null,
        ownerStatus: null,
      });

      await serve(MEMBER_AVATAR_KEY, OTHER_MEMBER);

      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('keeps serving a legacy avatars/<userId> key without a registry read', async () => {
      await serve(AVATAR_KEY, OTHER_MEMBER);

      expect(memberStorageKeys.findServingRegistration).not.toHaveBeenCalled();
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });

  // SEC-01 / SEC-04 / SEC-42: photos addressed by a public media reference
  // are looked up from their row and streamed, so neither the response nor a
  // redirect carries the uploader id; a raw forum key is refused on a
  // withdrawn post and on an anonymous thread.
  describe('public media references', () => {
    const POST_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const LISTING_ID = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    const FORUM_KEY = `forum-photos/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`;
    const LISTING_KEY = `listing-photos/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
    const ACTIVE_READER = { ...OTHER_MEMBER, status: 'active' };
    let query: jest.Mock;

    interface ForumPhotoRowFixture {
      storageKey: string | null;
      postAuthorId: string;
      postAuthorStatus: string | null;
      isThreadAnonymous: boolean;
      threadAuthorId: string | null;
      isWithdrawn: boolean;
      // SEC-158: the thread's community, absent for a flat thread.
      threadCommunityId?: string | null;
      isThreadCrossPosted?: boolean;
      hasCommunityRow?: boolean;
      // SEC-168: the community's takedown, archive and parent closures
      // admit the viewer.
      isCommunityOpenToViewer?: boolean;
      communityAccessTier?: string | null;
      isCommunitySpace?: boolean;
      viewerOwnRole?: string | null;
      viewerParentRole?: string | null;
    }

    const forumRow = (
      overrides: Partial<ForumPhotoRowFixture> = {},
    ): ForumPhotoRowFixture => ({
      storageKey: FORUM_KEY,
      postAuthorId: USER_SEGMENT,
      postAuthorStatus: 'active',
      isThreadAnonymous: true,
      threadAuthorId: USER_SEGMENT,
      isWithdrawn: false,
      ...overrides,
    });

    function streamingSink() {
      const sink = Object.assign(new PassThrough(), {
        req: Object.assign(new EventEmitter(), { method: 'GET' }),
        setHeader: jest.fn(),
        status: jest.fn(),
        redirect: jest.fn(),
      });
      sink.status.mockReturnValue(sink);
      sink.resume();
      return sink;
    }

    beforeEach(() => {
      query = jest.fn();
      (users as unknown as { query: jest.Mock }).query = query;
      storage.openObjectStream.mockImplementation(() =>
        Promise.resolve(Readable.from([Buffer.from([0xff, 0xd8, 0xff])])),
      );
    });

    it('streams a forum photo to a reader and never redirects', async () => {
      query.mockResolvedValueOnce([forumRow()]);
      const sink = streamingSink();
      await controller.serve(
        `forum-posts/${POST_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        sink as unknown as Response,
      );
      expect(query).toHaveBeenCalledWith(expect.any(String), [
        POST_ID,
        0,
        OTHER_MEMBER.userId,
      ]);
      expect(storage.openObjectStream).toHaveBeenCalledWith(FORUM_KEY);
      expect(sink.redirect).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('asks a signed-out caller for a session', async () => {
      await expect(
        serve(`forum-posts/${POST_ID}/photos/0`, null),
      ).rejects.toBeInstanceOf(UnauthorizedException);
      expect(query).not.toHaveBeenCalled();
    });

    it('refuses a withdrawn post to a reader (SEC-42)', async () => {
      query.mockResolvedValueOnce([forumRow({ isWithdrawn: true })]);
      await expect(
        serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.openObjectStream).not.toHaveBeenCalled();
    });

    it('still streams a withdrawn post to its author', async () => {
      query.mockResolvedValueOnce([
        forumRow({ isWithdrawn: true, postAuthorId: OTHER_MEMBER.userId }),
      ]);
      await controller.serve(
        `forum-posts/${POST_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        streamingSink() as unknown as Response,
      );
      expect(storage.openObjectStream).toHaveBeenCalledWith(FORUM_KEY);
    });

    it('refuses a reference whose row holds a session-gated key', async () => {
      query.mockResolvedValueOnce([
        forumRow({ storageKey: MESSAGE_IMAGE_KEY }),
      ]);
      await expect(
        serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('streams a listing gallery photo to an active member', async () => {
      query.mockResolvedValueOnce([{ value: LISTING_KEY }]);
      await controller.serve(
        `listings/${LISTING_ID}/photos/2`.split('/'),
        ACTIVE_READER as never,
        streamingSink() as unknown as Response,
      );
      expect(query).toHaveBeenCalledWith(expect.any(String), [LISTING_ID, 2]);
      expect(storage.openObjectStream).toHaveBeenCalledWith(LISTING_KEY);
    });

    // Members-only images: a row reference needs a session like the key it
    // names, and is refused before any read.
    it.each([
      ['a listing photo', `listings/${LISTING_ID}/photos/0`],
      ['an event cover', `events/${LISTING_ID}/cover`],
      ['a community avatar', `communities/${LISTING_ID}/avatar`],
      ['a listing menu', `listings/${LISTING_ID}/menu`],
    ])(
      'asks a signed-out caller for a session on %s, before any read',
      async (_label, reference) => {
        await expect(serve(reference, null)).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(query).not.toHaveBeenCalled();
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      },
    );

    it.each([UserStatus.Suspended, UserStatus.Deactivated])(
      'answers a %s account the 404 on a row reference, before any read',
      async (status) => {
        query.mockResolvedValue([{ value: LISTING_KEY, isWithdrawn: false }]);
        await expect(
          serve(`listings/${LISTING_ID}/photos/0`, {
            ...ACTIVE_READER,
            status,
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(query).not.toHaveBeenCalled();
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      },
    );

    it('serves a row reference to platform staff whatever their own account status', async () => {
      query.mockResolvedValueOnce([{ value: LISTING_KEY, isWithdrawn: false }]);
      await controller.serve(
        `listings/${LISTING_ID}/photos/0`.split('/'),
        {
          ...ACTIVE_READER,
          status: UserStatus.Suspended,
          role: 'admin',
        },
        streamingSink() as unknown as Response,
      );
      expect(storage.openObjectStream).toHaveBeenCalledWith(LISTING_KEY);
    });

    it.each([
      ['events', 'event-covers', 'FROM "events"'],
      ['communities', 'community-covers', 'FROM "communities"'],
    ])(
      'streams a %s cover by reference to an active member',
      async (segment, prefix, expectedSql) => {
        const coverKey = `${prefix}/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
        query.mockResolvedValueOnce([{ value: coverKey }]);
        await controller.serve(
          `${segment}/${LISTING_ID}/cover`.split('/'),
          ACTIVE_READER as never,
          streamingSink() as unknown as Response,
        );
        expect(query).toHaveBeenCalledWith(
          expect.stringContaining(expectedSql),
          [LISTING_ID],
        );
        expect(storage.openObjectStream).toHaveBeenCalledWith(coverKey);
      },
    );

    it('lets only the browser keep a listing photo, longer when the version matches', async () => {
      query.mockResolvedValue([{ value: LISTING_KEY, isWithdrawn: false }]);
      const unversioned = streamingSink();
      await controller.serve(
        `listings/${LISTING_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        unversioned as unknown as Response,
      );
      expect(unversioned.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
      const versioned = streamingSink();
      await controller.serve(
        `listings/${LISTING_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        versioned as unknown as Response,
        undefined,
        mediaReferenceVersion(LISTING_KEY, `listings/${LISTING_ID}/photos/0`),
      );
      expect(versioned.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=86400',
      );
    });

    it('keeps the short cache for a token minted for another reference', async () => {
      // The token covers the reference identity: the same key's token from
      // another surface is no version of this one.
      query.mockResolvedValue([{ value: LISTING_KEY, isWithdrawn: false }]);
      const sink = streamingSink();
      await controller.serve(
        `listings/${LISTING_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        sink as unknown as Response,
        undefined,
        mediaReferenceVersion(LISTING_KEY, `listings/${LISTING_ID}/cover`),
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
    });

    it('names the file photo.<ext> and sends no shared cache header', async () => {
      query.mockResolvedValue([{ value: LISTING_KEY, isWithdrawn: false }]);
      const sink = streamingSink();
      await controller.serve(
        `listings/${LISTING_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        sink as unknown as Response,
        undefined,
        mediaReferenceVersion(LISTING_KEY, `listings/${LISTING_ID}/photos/0`),
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Content-Disposition',
        'inline; filename="photo.webp"',
      );
      expect(sink.setHeader).not.toHaveBeenCalledWith(
        'CDN-Cache-Control',
        expect.anything(),
      );
    });

    it('refuses the cover of a taken-down event', async () => {
      query.mockResolvedValueOnce([
        {
          value: `event-covers/${USER_SEGMENT}/${FILE_SEGMENT}.webp`,
          isWithdrawn: true,
        },
      ]);
      await expect(
        serve(`events/${LISTING_ID}/cover`, ACTIVE_READER),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining(
          `"event_moderation"."subject_id" = "event"."id"::text`,
        ),
        [LISTING_ID],
      );
    });

    it('keeps the cover of a cancelled event readable', async () => {
      const eventCoverKey = `event-covers/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
      query.mockResolvedValueOnce([
        { value: eventCoverKey, isWithdrawn: false },
      ]);
      const sink = streamingSink();
      // A 404 here rejects and fails the test.
      await controller.serve(
        `events/${LISTING_ID}/cover`.split('/'),
        ACTIVE_READER as never,
        sink as unknown as Response,
      );
      expect(storage.openObjectStream).toHaveBeenCalledWith(eventCoverKey);
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
      // Only a takedown withdraws an event cover, so the gate never reads
      // the event's status.
      const [eventSql] = query.mock.calls[0] as [string, unknown[]];
      expect(eventSql).not.toContain(`"event"."status"`);
    });

    it('refuses the avatar of a taken-down community', async () => {
      query.mockResolvedValueOnce([
        {
          value: `community-avatars/${USER_SEGMENT}/${FILE_SEGMENT}.webp`,
          isWithdrawn: true,
        },
      ]);
      await expect(
        serve(`communities/${LISTING_ID}/avatar`, OTHER_MEMBER),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining(
          `"community_moderation"."subject_id" = "community"."slug"`,
        ),
        [LISTING_ID],
      );
    });

    it('keeps a forum photo in the private cache only', async () => {
      query.mockResolvedValueOnce([forumRow()]);
      const sink = streamingSink();
      await controller.serve(
        `forum-posts/${POST_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        sink as unknown as Response,
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=60',
      );
    });

    it('refuses a photo of a withdrawn listing to a member (minor 7)', async () => {
      query.mockResolvedValueOnce([{ value: LISTING_KEY, isWithdrawn: true }]);
      await expect(
        serve(`listings/${LISTING_ID}/photos/0`, OTHER_MEMBER),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a slot that holds a key of another kind (minor 4)', async () => {
      query.mockResolvedValueOnce([
        {
          value: `listing-menus/${USER_SEGMENT}/${FILE_SEGMENT}.pdf`,
          isWithdrawn: false,
        },
      ]);
      await expect(
        serve(`listings/${LISTING_ID}/photos/0`, ACTIVE_READER),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('streams a PDF menu as a sandboxed download', async () => {
      const menuKey = `listing-menus/${USER_SEGMENT}/${FILE_SEGMENT}.pdf`;
      query.mockResolvedValueOnce([
        { value: menuKey, fileName: 'Menu.pdf', isWithdrawn: false },
      ]);
      const sink = streamingSink();
      await controller.serve(
        `listings/${LISTING_ID}/menu`.split('/'),
        ACTIVE_READER as never,
        sink as unknown as Response,
      );
      expect(storage.openObjectStream).toHaveBeenCalledWith(menuKey);
      expect(sink.setHeader).toHaveBeenCalledWith(
        'Content-Security-Policy',
        "sandbox; default-src 'none'",
      );
      expect(sink.setHeader).toHaveBeenCalledWith(
        'X-Content-Type-Options',
        'nosniff',
      );
    });

    it('withholds a suspended reply author on an anonymous thread (minor 6)', async () => {
      query.mockResolvedValueOnce([
        forumRow({
          postAuthorId: 'replier-1',
          threadAuthorId: USER_SEGMENT,
          postAuthorStatus: 'suspended',
        }),
      ]);
      await expect(
        serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('keeps serving the masked author of an anonymous thread while suspended', async () => {
      query.mockResolvedValueOnce([
        forumRow({
          threadAuthorId: USER_SEGMENT,
          postAuthorStatus: 'suspended',
        }),
      ]);
      await controller.serve(
        `forum-posts/${POST_ID}/photos/0`.split('/'),
        ACTIVE_READER as never,
        streamingSink() as unknown as Response,
      );
      expect(storage.openObjectStream).toHaveBeenCalledWith(FORUM_KEY);
    });

    it('refuses an orphaned raw forum key to another member (minor 5)', async () => {
      query.mockResolvedValue([]);
      await expect(serve(FORUM_KEY, OTHER_MEMBER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('checks a raw work image against the forum photo rows and the community posts', async () => {
      query.mockResolvedValue([]);
      await serve(WORK_KEY, OTHER_MEMBER);
      // The forum's indexed photo rows (no legacy column read), then the
      // community posts holding the key (SEC-124).
      expect(query).toHaveBeenCalledTimes(2);
      const [communitySql, communityParameters] = query.mock.calls[1] as [
        string,
        unknown[],
      ];
      expect(communitySql).toContain('FROM "community_posts" p');
      expect(communityParameters).toEqual([WORK_KEY, OTHER_MEMBER.userId]);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('404s a listing slot that holds no member key', async () => {
      query.mockResolvedValueOnce([{ value: 'https://cdn.example.com/a.jpg' }]);
      await expect(
        serve(`listings/${LISTING_ID}/cover`, ACTIVE_READER),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a raw forum key from an anonymous thread to another member', async () => {
      query.mockResolvedValueOnce([
        { isThreadAnonymous: true, isWithdrawn: false },
      ]);
      await expect(serve(FORUM_KEY, OTHER_MEMBER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(response.redirect).not.toHaveBeenCalled();
    });

    it('refuses a raw forum key whose post was taken down (SEC-42)', async () => {
      query.mockResolvedValueOnce([
        { isThreadAnonymous: false, isWithdrawn: true },
      ]);
      await expect(serve(FORUM_KEY, OTHER_MEMBER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('keeps serving a raw forum key on a live named thread', async () => {
      query.mockResolvedValueOnce([
        { isThreadAnonymous: false, isWithdrawn: false },
      ]);
      await serve(FORUM_KEY, OTHER_MEMBER);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('serves the uploader their own raw forum key with no lookup', async () => {
      await serve(FORUM_KEY, LOGGED_IN);
      expect(query).not.toHaveBeenCalled();
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    // SEC-173: a legacy row holding the key as an absolute `/files/` URL,
    // under any origin, or as a relative `/files/<key>`, is rendered by
    // reference, so the reference route serves the key it names.
    describe('legacy /files/ row values (SEC-173)', () => {
      const OLD_ORIGIN_VALUE = `https://old-api.example.org/api/v1/files/${LISTING_KEY}`;
      const PHOTO_REFERENCE = `listings/${LISTING_ID}/photos/0`;

      afterEach(() => {
        resetImageUrlBaseForTesting();
      });

      it('streams the key an absolute URL under another origin names', async () => {
        query.mockResolvedValueOnce([
          { value: OLD_ORIGIN_VALUE, isWithdrawn: false },
        ]);
        const sink = streamingSink();
        await controller.serve(
          PHOTO_REFERENCE.split('/'),
          ACTIVE_READER as never,
          sink as unknown as Response,
        );
        expect(storage.openObjectStream).toHaveBeenCalledWith(LISTING_KEY);
        expect(sink.setHeader).toHaveBeenCalledWith(
          'Content-Disposition',
          'inline; filename="photo.webp"',
        );
      });

      it('streams the key a relative /files/<key> value names', async () => {
        query.mockResolvedValueOnce([
          { value: `/files/${LISTING_KEY}`, isWithdrawn: false },
        ]);
        await controller.serve(
          PHOTO_REFERENCE.split('/'),
          ACTIVE_READER as never,
          streamingSink() as unknown as Response,
        );
        expect(storage.openObjectStream).toHaveBeenCalledWith(LISTING_KEY);
      });

      it('matches the version token the read wrote from the stored value', async () => {
        setImageUrlBase('https://api.example.com');
        const renderedUrl = toImageUrlByReference(
          OLD_ORIGIN_VALUE,
          PHOTO_REFERENCE,
        );
        const writtenToken = new URL(renderedUrl ?? '').searchParams.get('v');
        expect(writtenToken).toBe(
          mediaReferenceVersion(OLD_ORIGIN_VALUE, PHOTO_REFERENCE),
        );
        query.mockResolvedValue([
          { value: OLD_ORIGIN_VALUE, isWithdrawn: false },
        ]);
        const versioned = streamingSink();
        await controller.serve(
          PHOTO_REFERENCE.split('/'),
          ACTIVE_READER as never,
          versioned as unknown as Response,
          undefined,
          writtenToken ?? undefined,
        );
        expect(versioned.setHeader).toHaveBeenCalledWith(
          'Cache-Control',
          'private, max-age=86400',
        );
        // A token made from the collapsed key is no version of this row.
        const keyToken = streamingSink();
        await controller.serve(
          PHOTO_REFERENCE.split('/'),
          ACTIVE_READER as never,
          keyToken as unknown as Response,
          undefined,
          mediaReferenceVersion(LISTING_KEY, PHOTO_REFERENCE),
        );
        expect(keyToken.setHeader).toHaveBeenCalledWith(
          'Cache-Control',
          'private, max-age=240',
        );
      });

      it.each([
        [
          'a tail that is no storage key',
          'https://old-api.example.org/files/listing-photos/not-a-key.webp',
        ],
        [
          'a tail naming a session-gated kind',
          `https://old-api.example.org/files/${MESSAGE_IMAGE_KEY}`,
        ],
        [
          'a trusted external host whose path ends in a key',
          `https://images.unsplash.com/files/${LISTING_KEY}`,
        ],
      ])('404s %s', async (_label, value) => {
        query.mockResolvedValueOnce([{ value, isWithdrawn: false }]);
        await expect(
          serve(PHOTO_REFERENCE, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      });

      it('still refuses a withdrawn listing whose row holds an absolute URL', async () => {
        query.mockResolvedValueOnce([
          { value: OLD_ORIGIN_VALUE, isWithdrawn: true },
        ]);
        await expect(
          serve(PHOTO_REFERENCE, OTHER_MEMBER),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      });

      it('streams a forum photo stored as an absolute URL under another origin', async () => {
        query.mockResolvedValueOnce([
          forumRow({
            storageKey: `https://old-api.example.org/files/${FORUM_KEY}`,
          }),
        ]);
        const sink = streamingSink();
        await controller.serve(
          `forum-posts/${POST_ID}/photos/0`.split('/'),
          ACTIVE_READER as never,
          sink as unknown as Response,
        );
        expect(storage.openObjectStream).toHaveBeenCalledWith(FORUM_KEY);
        expect(sink.setHeader).toHaveBeenCalledWith(
          'Cache-Control',
          'private, max-age=60',
        );
      });

      it('404s a forum photo whose absolute URL names a session-gated kind', async () => {
        query.mockResolvedValueOnce([
          forumRow({
            storageKey: `https://old-api.example.org/files/${MESSAGE_IMAGE_KEY}`,
          }),
        ]);
        await expect(
          serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      });
    });

    // SEC-158: a thread posted in a gated community shows its photos only to
    // the readers the thread page admits, on both routes.
    describe('threads posted in a gated community', () => {
      const COMMUNITY_ID = 'cccccccc-1111-4111-8111-cccccccccccc';
      const STAFF_READER = { ...ACTIVE_READER, role: 'moderator' };
      const gatedThread = {
        threadCommunityId: COMMUNITY_ID,
        isThreadCrossPosted: false,
        hasCommunityRow: true,
        isCommunityOpenToViewer: true,
        communityAccessTier: 'invite',
        isCommunitySpace: false,
        viewerOwnRole: null,
        viewerParentRole: null,
      };
      // A named thread whose reply author is neither the viewer nor masked.
      const gatedForumRow = (overrides: Partial<ForumPhotoRowFixture> = {}) =>
        forumRow({
          isThreadAnonymous: false,
          threadAuthorId: 'thread-author-1',
          ...gatedThread,
          ...overrides,
        });
      const gatedKeyRow = (overrides: Record<string, unknown> = {}) => ({
        isThreadAnonymous: false,
        isWithdrawn: false,
        ...gatedThread,
        ...overrides,
      });

      async function streamReference(viewer: unknown): Promise<void> {
        await controller.serve(
          `forum-posts/${POST_ID}/photos/0`.split('/'),
          viewer as never,
          streamingSink() as unknown as Response,
        );
      }

      it('streams the photo to a member of the community', async () => {
        query.mockResolvedValueOnce([
          gatedForumRow({ viewerOwnRole: 'member' }),
        ]);
        await streamReference(ACTIVE_READER);
        expect(storage.openObjectStream).toHaveBeenCalledWith(FORUM_KEY);
      });

      it('refuses the photo to a member off the roster', async () => {
        query.mockResolvedValueOnce([gatedForumRow()]);
        await expect(
          serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      });

      it('refuses the photo to a former member of a space whose parent row is gone', async () => {
        query.mockResolvedValueOnce([
          gatedForumRow({ isCommunitySpace: true, viewerOwnRole: 'member' }),
        ]);
        await expect(
          serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it('keeps streaming the photo to platform staff and to the post author', async () => {
        query.mockResolvedValueOnce([gatedForumRow()]);
        await streamReference(STAFF_READER);
        query.mockResolvedValueOnce([
          gatedForumRow({ postAuthorId: OTHER_MEMBER.userId }),
        ]);
        await streamReference(ACTIVE_READER);
        expect(storage.openObjectStream).toHaveBeenCalledTimes(2);
      });

      it('keeps streaming a public community thread and a cross-posted one to anyone', async () => {
        query.mockResolvedValueOnce([
          gatedForumRow({ communityAccessTier: 'public' }),
        ]);
        await streamReference(ACTIVE_READER);
        query.mockResolvedValueOnce([
          gatedForumRow({ isThreadCrossPosted: true }),
        ]);
        await streamReference(ACTIVE_READER);
        expect(storage.openObjectStream).toHaveBeenCalledTimes(2);
      });

      it('keeps streaming a thread posted in no community', async () => {
        query.mockResolvedValueOnce([
          gatedForumRow({ threadCommunityId: null, hasCommunityRow: false }),
        ]);
        await streamReference(ACTIVE_READER);
        expect(storage.openObjectStream).toHaveBeenCalledWith(FORUM_KEY);
      });

      it('asks a signed-out caller for a session on a raw key, before any read', async () => {
        query.mockResolvedValueOnce([gatedKeyRow()]);
        await expect(serve(FORUM_KEY, null)).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        expect(query).not.toHaveBeenCalled();
        expect(response.redirect).not.toHaveBeenCalled();
      });

      it('refuses a raw key to a member off the roster', async () => {
        query.mockResolvedValueOnce([gatedKeyRow()]);
        await expect(serve(FORUM_KEY, OTHER_MEMBER)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(query).toHaveBeenCalledWith(expect.any(String), [
          FORUM_KEY,
          OTHER_MEMBER.userId,
        ]);
      });

      it('serves a raw key to a member of the community', async () => {
        query.mockResolvedValueOnce([gatedKeyRow({ viewerOwnRole: 'member' })]);
        await serve(FORUM_KEY, OTHER_MEMBER);
        expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      });

      it('serves a raw key to platform staff with no forum lookup', async () => {
        query.mockResolvedValue([]);
        await serve(FORUM_KEY, STAFF_READER);
        expect(query).not.toHaveBeenCalledWith(
          expect.stringContaining('FROM "forum_post" p'),
          expect.anything(),
        );
        expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      });

      it('keeps serving a raw key of a public community thread to a member off the roster', async () => {
        query.mockResolvedValueOnce([
          gatedKeyRow({ communityAccessTier: 'public' }),
        ]);
        await serve(FORUM_KEY, OTHER_MEMBER);
        expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      });

      // SEC-168: an archived or taken-down community, or a space under a
      // closed parent, reads `isCommunityOpenToViewer` false for a viewer
      // its closures shut out, whatever the tier or the cross-post says.
      it('refuses the photo of a closed community, public or cross-posted, to a member', async () => {
        query.mockResolvedValueOnce([
          gatedForumRow({
            communityAccessTier: 'public',
            isCommunityOpenToViewer: false,
          }),
        ]);
        await expect(
          serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
        query.mockResolvedValueOnce([
          gatedForumRow({
            isThreadCrossPosted: true,
            isCommunityOpenToViewer: false,
          }),
        ]);
        await expect(
          serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      });

      it('refuses the photo of a thread whose community row is gone', async () => {
        query.mockResolvedValueOnce([
          gatedForumRow({
            hasCommunityRow: false,
            isCommunityOpenToViewer: false,
            communityAccessTier: null,
            isThreadCrossPosted: true,
          }),
        ]);
        await expect(
          serve(`forum-posts/${POST_ID}/photos/0`, ACTIVE_READER),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(storage.openObjectStream).not.toHaveBeenCalled();
      });

      it('refuses a raw key of a closed public community thread to a member', async () => {
        query.mockResolvedValueOnce([
          gatedKeyRow({
            communityAccessTier: 'public',
            isCommunityOpenToViewer: false,
          }),
        ]);
        await expect(serve(FORUM_KEY, OTHER_MEMBER)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        expect(response.redirect).not.toHaveBeenCalled();
      });
    });
  });

  // Studio landing: a landing-scoped key names nobody, and is served only
  // while a `studio_landing_photos` row stores it.
  describe('landing-scoped keys', () => {
    const LANDING_KEY = `studio-landing/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`;
    let query: jest.Mock;

    beforeEach(() => {
      query = jest.fn();
      (users as unknown as { query: jest.Mock }).query = query;
    });

    it('serves a landing photo while a row stores it and 404s it after', async () => {
      query.mockResolvedValueOnce([{ found: 1 }]);
      await serve(LANDING_KEY, null);
      expect(query).toHaveBeenCalledWith(
        'SELECT 1 AS "found" FROM "studio_landing_photos" WHERE "image_key" = $1 LIMIT 1',
        [LANDING_KEY],
      );
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);

      response.redirect.mockClear();
      query.mockResolvedValueOnce([]);
      await expect(serve(LANDING_KEY, null)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(response.redirect).not.toHaveBeenCalled();
    });
  });

  // Homepage landing: a homepage-landing-scoped key names nobody, is
  // signed-out readable, and is served only while a `landing_feature` slot
  // stores it and would show it now (`isServableHomepageLandingKey`): a
  // member slot's `copy.photoKey` while the member still shows their photo,
  // or a community, gathering or story slot's `copy.imageKey`.
  describe('homepage-landing-scoped keys', () => {
    const HOMEPAGE_LANDING_KEY = `homepage-landing/${USER_SEGMENT}/${FILE_SEGMENT}.jpg`;
    const ADMIN_VIEWER = { ...OTHER_MEMBER, role: 'admin' };
    let query: jest.Mock;

    beforeEach(() => {
      query = jest.fn();
      (users as unknown as { query: jest.Mock }).query = query;
    });

    // One recorded `users.query` call, as SQL text and parameters.
    const queryCallAt = (callIndex: number): [string, unknown[]] | undefined =>
      (query.mock.calls as [string, unknown[]][])[callIndex];

    // The one SQL the serving rule runs, with whitespace collapsed.
    const servingSqlOf = (callIndex: number): string =>
      String(queryCallAt(callIndex)?.[0]).replace(/\s+/g, ' ').trim();

    it('serves a homepage-landing key a landing slot stores, signed out, through the shared rule', async () => {
      query.mockResolvedValueOnce([{ found: 1 }]);
      await serve(HOMEPAGE_LANDING_KEY, null);
      expect(query).toHaveBeenCalledTimes(1);
      expect(queryCallAt(0)).toEqual([
        SERVABLE_HOMEPAGE_LANDING_KEY_SQL,
        [HOMEPAGE_LANDING_KEY, false],
      ]);
      const servingSql = servingSqlOf(0);
      expect(servingSql).toContain('FROM "landing_feature" lf');
      expect(servingSql).toContain(`lf."section" = 'member'`);
      expect(servingSql).toContain(`lf."copy"->>'photoKey' = $1`);
      // Community, gathering and story slots serve their own cover copies.
      expect(servingSql).toContain(`lf."copy"->>'imageKey' = $1`);
      expect(servingSql).toContain(`lf."section" = 'community'`);
      expect(servingSql).toContain(`lf."section" = 'gathering'`);
      expect(servingSql).toContain(`lf."section" = 'story'`);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      // Signed-out readable kinds stay out of every shared cache too.
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
      // The key names nobody, so no uploader status is looked up.
      expect(users.findOne).not.toHaveBeenCalled();
    });

    it('404s a homepage-landing key whose member turned photoVisible off', async () => {
      // The query filters on the member's photo, consent, visibility, hide
      // and account status, so a member who hid their photo yields no row.
      query.mockResolvedValue([]);
      await expect(serve(HOMEPAGE_LANDING_KEY, null)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      const servingSql = servingSqlOf(0);
      expect(servingSql).toContain('p."photo_visible" = true');
      expect(servingSql).toContain('p."featured_consent" = true');
      expect(servingSql).toContain(`p."visibility" = 'open'`);
      expect(servingSql).toContain(
        '(p."hidden_until" IS NULL OR p."hidden_until" <= now())',
      );
      expect(servingSql).toContain(`u."status" = 'active'`);
      // Staff viewers are held to the same member rules.
      await expect(
        serve(HOMEPAGE_LANDING_KEY, ADMIN_VIEWER),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(response.redirect).not.toHaveBeenCalled();
    });

    it('serves a member photo on a paused slot to platform staff alone', async () => {
      // The member branch reads `(lf."active" = true OR $2)`, so the second
      // parameter decides whether a paused slot still serves.
      query.mockResolvedValueOnce([]);
      await expect(serve(HOMEPAGE_LANDING_KEY, null)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(queryCallAt(0)?.[1]).toEqual([HOMEPAGE_LANDING_KEY, false]);
      expect(servingSqlOf(0)).toContain(`AND (lf."active" = true OR $2)`);

      query.mockResolvedValueOnce([{ found: 1 }]);
      await serve(HOMEPAGE_LANDING_KEY, ADMIN_VIEWER);
      expect(queryCallAt(1)?.[1]).toEqual([HOMEPAGE_LANDING_KEY, true]);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('404s a community cover copy once the community is unlisted or taken down', async () => {
      query.mockResolvedValueOnce([]);
      await expect(serve(HOMEPAGE_LANDING_KEY, null)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      const servingSql = servingSqlOf(0);
      expect(servingSql).toContain(`c."is_publicly_listed" = true`);
      expect(servingSql).toContain(
        `community_moderation."subject_id" IN (c."slug", c."id"::text)`,
      );
    });

    it('404s a homepage-landing key no row stores', async () => {
      query.mockResolvedValueOnce([]);
      await expect(
        serve(HOMEPAGE_LANDING_KEY, LOGGED_IN),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(queryCallAt(0)?.[1]).toEqual([HOMEPAGE_LANDING_KEY, false]);
      expect(response.redirect).not.toHaveBeenCalled();
    });

    it('serves a homepage-landing key to an account that is not active, as it does signed out', async () => {
      query.mockResolvedValueOnce([{ found: 1 }]);
      await serve(HOMEPAGE_LANDING_KEY, {
        ...OTHER_MEMBER,
        status: UserStatus.Suspended,
      });
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });

  // Members-only images: a public copy key (`public-copies/<uuid>/<uuid>`)
  // names nobody, is signed-out readable, and is served only while its
  // `public_copies` row says the surface is still public with the same
  // source (`isServablePublicCopyKey`).
  describe('public copy keys', () => {
    const PUBLIC_COPY_KEY = `public-copies/${FILE_SEGMENT}/${USER_SEGMENT}.webp`;
    const ADMIN_VIEWER = { ...OTHER_MEMBER, role: 'admin' };
    let query: jest.Mock;

    beforeEach(() => {
      query = jest.fn();
      (users as unknown as { query: jest.Mock }).query = query;
    });

    it('serves a public copy signed out while its surface is public, through the shared rule', async () => {
      query.mockResolvedValueOnce([{ '?column?': 1 }]);
      await serve(PUBLIC_COPY_KEY, null);
      expect(query).toHaveBeenCalledWith(SERVABLE_PUBLIC_COPY_SQL, [
        PUBLIC_COPY_KEY,
      ]);
      expect(storage.createPresignedDownload).toHaveBeenCalledWith(
        PUBLIC_COPY_KEY,
        { asAttachment: false },
      );
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, max-age=240',
      );
      // The key names nobody, so no owner status is looked up.
      expect(users.findOne).not.toHaveBeenCalled();
    });

    it('404s a public copy whose surface closed or whose source changed, for every viewer', async () => {
      query.mockResolvedValue([]);
      for (const viewer of [null, OTHER_MEMBER, ADMIN_VIEWER]) {
        await expect(serve(PUBLIC_COPY_KEY, viewer)).rejects.toBeInstanceOf(
          NotFoundException,
        );
      }
      expect(storage.validateImageMagicBytes).not.toHaveBeenCalled();
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('404s a public-copies value that is no well-formed key, with no read', async () => {
      await expect(
        serve(`public-copies/${FILE_SEGMENT}/${USER_SEGMENT}.svg`, null),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        serve(`public-copies/${USER_SEGMENT}.webp`, null),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(query).not.toHaveBeenCalled();
    });
  });

  // VJ keys name nobody and are served to an admin and to a holder of the
  // vj_operator grant, as a 404 to everyone else so the route never reveals
  // which keys exist.
  describe('VJ keys', () => {
    const VJ_CLIP_KEY = `vj-clips/${USER_SEGMENT}/${FILE_SEGMENT}.mp4`;
    const VJ_THUMBNAIL_KEY = `vj-thumbnails/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
    // The admin's id is the key's middle segment, so a pass cannot come from
    // the uploader-only fallback.
    const ADMIN = { ...LOGGED_IN, role: 'admin' };
    const MODERATOR = { ...OTHER_MEMBER, role: 'moderator' };
    const MEMBER = { ...OTHER_MEMBER, role: 'member' };

    it('serves a VJ key to an admin and 404s it for a moderator', async () => {
      for (const key of [VJ_CLIP_KEY, VJ_THUMBNAIL_KEY]) {
        response.redirect.mockClear();
        response.setHeader.mockClear();
        await serve(key, { ...OTHER_MEMBER, role: 'admin' });
        expect(storage.createPresignedDownload).toHaveBeenLastCalledWith(key, {
          asAttachment: false,
        });
        expect(response.setHeader).toHaveBeenCalledWith(
          'Cache-Control',
          'private, no-store',
        );
        expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      }

      storage.createPresignedDownload.mockClear();
      for (const key of [VJ_CLIP_KEY, VJ_THUMBNAIL_KEY]) {
        await expect(serve(key, MODERATOR)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(serve(key, MEMBER)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(serve(key, null)).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
      }
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
      expect(storage.validateImageMagicBytes).toHaveBeenCalledTimes(2);
    });

    it('refuses a member whose id is the middle segment of the key', async () => {
      await expect(
        serve(VJ_CLIP_KEY, { ...LOGGED_IN, role: 'member' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await serve(VJ_CLIP_KEY, ADMIN);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('skips the suspension lookup for VJ keys', async () => {
      await serve(VJ_CLIP_KEY, { ...OTHER_MEMBER, role: 'admin' });
      await serve(VJ_THUMBNAIL_KEY, { ...OTHER_MEMBER, role: 'admin' });
      expect(users.findOne).not.toHaveBeenCalled();
      // An admin is answered on the role alone.
      expect(staffRoles.exists).not.toHaveBeenCalled();
    });

    it('serves a VJ key to a member holding the vj_operator grant', async () => {
      grantsByUserId.set(OTHER_MEMBER.userId, ['vj_operator']);
      for (const key of [VJ_CLIP_KEY, VJ_THUMBNAIL_KEY]) {
        response.redirect.mockClear();
        await serve(key, MEMBER);
        expect(storage.createPresignedDownload).toHaveBeenLastCalledWith(key, {
          asAttachment: false,
        });
        expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      }
      expect(staffRoles.exists).toHaveBeenCalledWith({
        where: [{ userId: OTHER_MEMBER.userId, role: 'vj_operator' }],
      });
    });

    it('404s a VJ key for a member holding an unrelated grant', async () => {
      grantsByUserId.set(OTHER_MEMBER.userId, ['music_manager_producer']);
      await expect(serve(VJ_CLIP_KEY, MEMBER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('404s a .mp4 key whose bytes are no MP4', async () => {
      storage.validateImageMagicBytes.mockResolvedValue('mismatch');
      await expect(
        serve(VJ_CLIP_KEY, { ...OTHER_MEMBER, role: 'admin' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.validateImageMagicBytes).toHaveBeenCalledWith(VJ_CLIP_KEY);
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    // v2: the clip's animated preview, recorded in the browser.
    const VJ_WEBM_PREVIEW_KEY = `vj-previews/${USER_SEGMENT}/${FILE_SEGMENT}.webm`;
    const VJ_MP4_PREVIEW_KEY = `vj-previews/${USER_SEGMENT}/${FILE_SEGMENT}.mp4`;

    it('serves a preview key to an admin and 404s it for a moderator', async () => {
      for (const key of [VJ_WEBM_PREVIEW_KEY, VJ_MP4_PREVIEW_KEY]) {
        await expect(serve(key, null)).rejects.toBeInstanceOf(
          UnauthorizedException,
        );
        await expect(serve(key, MODERATOR)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        await expect(serve(key, MEMBER)).rejects.toBeInstanceOf(
          NotFoundException,
        );
        // The member whose id is the key's middle segment gets no pass from
        // the uploader-only fallback.
        await expect(
          serve(key, { ...LOGGED_IN, role: 'member' }),
        ).rejects.toBeInstanceOf(NotFoundException);
      }
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();

      for (const key of [VJ_WEBM_PREVIEW_KEY, VJ_MP4_PREVIEW_KEY]) {
        response.redirect.mockClear();
        response.setHeader.mockClear();
        await serve(key, { ...OTHER_MEMBER, role: 'admin' });
        expect(storage.createPresignedDownload).toHaveBeenLastCalledWith(key, {
          asAttachment: false,
        });
        expect(response.setHeader).toHaveBeenCalledWith(
          'Cache-Control',
          'private, no-store',
        );
        expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
      }
      expect(users.findOne).not.toHaveBeenCalled();
    });

    it('404s a .mp4 preview whose brand is QuickTime', async () => {
      // An `ftyp` box whose major brand is `qt  `: a MOV, which a browser
      // recorder never writes.
      const quickTimeBytes = Uint8Array.from([
        0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0, 0, 0,
        0,
      ]);
      const mp4ContentType = contentTypeForStorageKey(VJ_MP4_PREVIEW_KEY);
      expect(mp4ContentType).toBe('video/mp4');
      storage.validateImageMagicBytes.mockImplementation((key: string) =>
        Promise.resolve(
          magicBytesMatchContentType(
            quickTimeBytes,
            contentTypeForStorageKey(key),
          )
            ? 'valid'
            : 'mismatch',
        ),
      );
      await expect(
        serve(VJ_MP4_PREVIEW_KEY, { ...OTHER_MEMBER, role: 'admin' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(storage.validateImageMagicBytes).toHaveBeenCalledWith(
        VJ_MP4_PREVIEW_KEY,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
      expect(response.redirect).not.toHaveBeenCalled();
    });
  });

  // SEC-128: a presigned PUT can be replayed on its key until it expires, so
  // a pass is memoised only once the object can no longer be overwritten.
  describe('magic-byte memo and replayed uploads (SEC-128)', () => {
    const withMetadata = (verdict: string, lastModified: Date | null) => ({
      verdict,
      lastModified,
      eTag: '"etag"',
    });

    it('re-validates every serve while the presigned PUT could still be replayed', async () => {
      storage.validateImageMagicBytesWithMetadata.mockResolvedValue(
        withMetadata('valid', new Date()),
      );
      await serve(AVATAR_KEY, LOGGED_IN);
      await serve(AVATAR_KEY, LOGGED_IN);
      expect(storage.validateImageMagicBytesWithMetadata).toHaveBeenCalledTimes(
        2,
      );
    });

    it('refuses bytes swapped in by a replay after a clean first serve', async () => {
      storage.validateImageMagicBytesWithMetadata
        .mockResolvedValueOnce(withMetadata('valid', new Date()))
        // A JPEG carrying a GPS block (SEC-43) answers `mismatch` too.
        .mockResolvedValueOnce(withMetadata('mismatch', new Date()));
      await serve(AVATAR_KEY, LOGGED_IN);
      await expect(serve(AVATAR_KEY, LOGGED_IN)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('never memoises an object whose bucket sent no LastModified', async () => {
      storage.validateImageMagicBytesWithMetadata.mockResolvedValue(
        withMetadata('valid', null),
      );
      await serve(AVATAR_KEY, LOGGED_IN);
      await serve(AVATAR_KEY, LOGGED_IN);
      expect(storage.validateImageMagicBytesWithMetadata).toHaveBeenCalledTimes(
        2,
      );
    });

    it('memoises a sealed object, and reads it again once the memo expires', async () => {
      const now = jest
        .spyOn(Date, 'now')
        .mockReturnValue(Date.parse('2026-12-02T12:00:00Z'));
      try {
        storage.validateImageMagicBytesWithMetadata.mockResolvedValue(
          withMetadata('valid', new Date('2026-12-02T11:00:00Z')),
        );
        await serve(AVATAR_KEY, LOGGED_IN);
        await serve(AVATAR_KEY, LOGGED_IN);
        expect(
          storage.validateImageMagicBytesWithMetadata,
        ).toHaveBeenCalledTimes(1);
        now.mockReturnValue(Date.parse('2026-12-02T12:11:00Z'));
        await serve(AVATAR_KEY, LOGGED_IN);
        expect(
          storage.validateImageMagicBytesWithMetadata,
        ).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
      }
    });
  });

  // SEC-124: a raw key a community post holds follows the community
  // board's read rules on the key route.
  describe('community post photos on the key route (SEC-124)', () => {
    const ACTIVE_READER = { ...OTHER_MEMBER, status: 'active', role: 'member' };
    const STAFF_VIEWER = { ...ACTIVE_READER, role: 'moderator' };
    let query: jest.Mock;

    const postHolder = (overrides: Record<string, unknown> = {}) => ({
      isPostWithdrawn: false,
      communityId: 'cccccccc-1111-4111-8111-cccccccccccc',
      hasCommunityRow: true,
      accessTier: 'public',
      isArchived: false,
      isSpace: false,
      isCommunityTakenDown: false,
      isParentClosed: false,
      viewerOwnRole: null,
      viewerParentRole: null,
      ...overrides,
    });

    // The forum lookup finds nothing; the community lookup answers `rows`.
    function answerCommunityPosts(rows: unknown[]): void {
      query.mockImplementation((sql: string) =>
        Promise.resolve(sql.includes('FROM "community_posts" p') ? rows : []),
      );
    }

    beforeEach(() => {
      query = jest.fn().mockResolvedValue([]);
      (users as unknown as { query: jest.Mock }).query = query;
    });

    it('keeps serving a key no community post holds', async () => {
      await serve(WORK_KEY, ACTIVE_READER);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('refuses the photo of a deleted or taken-down post to a member', async () => {
      answerCommunityPosts([postHolder({ isPostWithdrawn: true })]);
      await expect(serve(WORK_KEY, ACTIVE_READER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('asks a signed-out caller for a session on a post photo, before any read', async () => {
      answerCommunityPosts([postHolder()]);
      await expect(serve(WORK_KEY, null)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('refuses a non-member a photo from a private community', async () => {
      answerCommunityPosts([postHolder({ accessTier: 'private' })]);
      await expect(serve(WORK_KEY, ACTIVE_READER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('serves a member a photo from a private community', async () => {
      answerCommunityPosts([
        postHolder({ accessTier: 'private', viewerOwnRole: 'member' }),
      ]);
      await serve(WORK_KEY, ACTIVE_READER);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('refuses a member once the community is taken down, and serves its staff', async () => {
      answerCommunityPosts([
        postHolder({ isCommunityTakenDown: true, viewerOwnRole: 'member' }),
      ]);
      await expect(serve(WORK_KEY, ACTIVE_READER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      answerCommunityPosts([
        postHolder({ isCommunityTakenDown: true, viewerOwnRole: 'mod' }),
      ]);
      await serve(WORK_KEY, ACTIVE_READER);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('refuses when any of several holding posts is withdrawn', async () => {
      answerCommunityPosts([
        postHolder(),
        postHolder({ isPostWithdrawn: true }),
      ]);
      await expect(serve(WORK_KEY, ACTIVE_READER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('serves platform staff a withdrawn post photo kept out of every cache', async () => {
      answerCommunityPosts([postHolder({ isPostWithdrawn: true })]);
      await serve(WORK_KEY, STAFF_VIEWER);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-store',
      );
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('serves the uploader with no community lookup', async () => {
      answerCommunityPosts([postHolder({ isPostWithdrawn: true })]);
      await serve(WORK_KEY, LOGGED_IN);
      expect(query).not.toHaveBeenCalled();
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });

  // SEC-125: a raw listing, review, event or community photo key gets the
  // takedown verdict its opaque reference gets.
  describe('row photo keys on the key route (SEC-125)', () => {
    const LISTING_PHOTO_KEY = `listing-photos/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
    const EVENT_COVER_KEY = `event-covers/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
    const COMMUNITY_AVATAR_KEY = `community-avatars/${USER_SEGMENT}/${FILE_SEGMENT}.webp`;
    const STAFF_VIEWER = { ...OTHER_MEMBER, role: 'admin' };
    let query: jest.Mock;

    beforeEach(() => {
      query = jest.fn().mockResolvedValue([]);
      (users as unknown as { query: jest.Mock }).query = query;
    });

    it('keeps serving a key no row holds', async () => {
      await serve(EVENT_COVER_KEY, OTHER_MEMBER);
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it.each([
      ['a listing photo', LISTING_PHOTO_KEY],
      ['an event cover', EVENT_COVER_KEY],
      ['a community avatar', COMMUNITY_AVATAR_KEY],
    ])('refuses %s whose holding surface is withdrawn', async (_label, key) => {
      query.mockResolvedValue([{ isWithdrawn: true }]);
      await expect(serve(key, OTHER_MEMBER)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // Signed out, the session is asked for before the holder is read.
      await expect(serve(key, null)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(storage.createPresignedDownload).not.toHaveBeenCalled();
    });

    it('refuses when any of several holders is withdrawn', async () => {
      query.mockResolvedValue([{ isWithdrawn: false }, { isWithdrawn: true }]);
      await expect(
        serve(LISTING_PHOTO_KEY, OTHER_MEMBER),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('serves a live surface with the ordinary private cache', async () => {
      query.mockResolvedValue([{ isWithdrawn: false }]);
      await serve(LISTING_PHOTO_KEY, OTHER_MEMBER);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        expect.stringMatching(/^private, max-age=\d+$/),
      );
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('reads the listing tables with the viewer for the listing kinds alone', async () => {
      await serve(LISTING_PHOTO_KEY, OTHER_MEMBER);
      const [listingSql, listingParameters] = query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(listingSql).toContain('FROM "listings" "listing"');
      expect(listingSql).toContain('"listing_co_managers"');
      expect(listingParameters).toEqual([
        LISTING_PHOTO_KEY,
        OTHER_MEMBER.userId,
      ]);

      query.mockClear();
      await serve(EVENT_COVER_KEY, OTHER_MEMBER);
      const [eventSql, eventParameters] = query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(eventSql).not.toContain('FROM "listings" "listing"');
      expect(eventParameters).toEqual([EVENT_COVER_KEY]);
    });

    it('serves platform staff a withdrawn surface kept out of every cache', async () => {
      query.mockResolvedValue([{ isWithdrawn: true }]);
      await serve(EVENT_COVER_KEY, STAFF_VIEWER);
      expect(response.setHeader).toHaveBeenCalledWith(
        'Cache-Control',
        'private, no-store',
      );
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });

    it('serves the uploader with no holder lookup', async () => {
      query.mockResolvedValue([{ isWithdrawn: true }]);
      await serve(LISTING_PHOTO_KEY, LOGGED_IN);
      expect(query).not.toHaveBeenCalled();
      expect(response.redirect).toHaveBeenCalledWith(302, PRESIGNED_DOWNLOAD);
    });
  });
});
