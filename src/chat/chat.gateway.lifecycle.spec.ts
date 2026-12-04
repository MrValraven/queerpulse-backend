// The `cookie` package (v2) is ESM-only, which ts-jest cannot load. Same
// module mock the other chat gateway specs use; every client below presents
// `handshake.auth.token`.
jest.mock('cookie', () => ({ parseCookie: jest.fn(() => ({})) }));

/**
 * Pins the `/chat` socket lifecycle through the gateway's own handlers: the
 * handshake verdicts and what lands on `client.data`, the handshake bucket's
 * place before the claims checks, `session:reauth` acks and drops, the
 * expiry drop that marks the presence grace, the room-scoped session-revoked
 * drop, the lockdown drop, the disconnect cleanup and the idle bucket sweep.
 * Written before chat moved onto `GatewayLifecycle`
 * (`src/realtime-gateway/`), so it holds the behaviour both before and after
 * that move.
 */
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { socketTicketService } from '../auth/socket-ticket.service';
import { ConnectionsService } from '../connections/connections.service';
import { IdentitiesService } from '../identities/identities.service';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { MessagingCoreService } from '../messaging/messaging-core.service';
import { MessagingService } from '../messaging/messaging.service';
import { MetricsService } from '../metrics/metrics.service';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { PreferencesService } from '../preferences/preferences.service';
import { BlockFilterService } from '../social/block-filter.service';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { ChatGateway, IDLE_BUCKET_SWEEP_INTERVAL_MS } from './chat.gateway';
import { MailboxTypingAggregator } from './mailbox-typing-aggregator';
import { PresenceService, PRESENCE_GRACE_WINDOW_MS } from './presence.service';
import { TokenBucketLimiter } from './ws-rate-limiter';

const START = Date.UTC(2026, 11, 4, 18, 0, 0);
const ACCESS_TTL_MS = 15 * 60_000;
/** Message, typing, delivered, join, leave, read, presence snapshot,
 *  handshake and reauth. */
const CHAT_BUCKET_COUNT = 9;
const TOKEN_EXPIRED_FRAME = {
  status: 'error',
  code: 'TOKEN_EXPIRED',
  message: 'Token expired',
};

interface FakeClient {
  id: string;
  data: Record<string, unknown>;
  handshake: {
    auth: { token?: string };
    headers: { cookie?: string };
  };
  join: jest.Mock;
  emit: jest.Mock;
  disconnect: jest.Mock;
  connected: boolean;
}

interface Harness {
  gateway: ChatGateway;
  presence: PresenceService;
  verifyAsync: jest.Mock;
  refreshTokens: { exists: jest.Mock };
  platformSettings: { get: jest.Mock };
  users: { findById: jest.Mock };
  metrics: {
    incrementWebsocketConnections: jest.Mock;
    decrementWebsocketConnections: jest.Mock;
  };
  connections: { allAcceptedConnectionUserIds: jest.Mock };
  namespaceIn: jest.Mock;
  roomDisconnectSockets: jest.Mock;
  fetchSockets: jest.Mock;
  disconnectAllSockets: jest.Mock;
}

async function createHarness(): Promise<Harness> {
  const verifyAsync = jest.fn();
  const refreshTokens = { exists: jest.fn().mockResolvedValue(true) };
  const platformSettings = {
    get: jest.fn().mockResolvedValue({
      lockdownEnabled: false,
      lockdownAllowsModerators: false,
      lockdownMessage: null,
    }),
  };
  const users = {
    findById: jest.fn((userId: string) =>
      Promise.resolve({
        id: userId,
        role: UserRole.Member,
        status: UserStatus.Active,
      }),
    ),
  };
  const metrics = {
    incrementWebsocketConnections: jest.fn(),
    decrementWebsocketConnections: jest.fn(),
  };
  const connections = {
    allAcceptedConnectionUserIds: jest.fn().mockResolvedValue([]),
  };
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      ChatGateway,
      PresenceService,
      {
        provide: MessagingCoreService,
        useValue: { toMessageResponses: jest.fn() },
      },
      { provide: JwtService, useValue: { verifyAsync } },
      {
        provide: ConfigService,
        useValue: { getOrThrow: jest.fn().mockReturnValue('secret') },
      },
      {
        provide: MessagingService,
        useValue: { canJoinConversationLive: jest.fn() },
      },
      { provide: ConnectionsService, useValue: connections },
      { provide: UsersService, useValue: users },
      {
        provide: IdentitiesService,
        useValue: {
          getById: jest.fn(),
          describeIdentities: jest.fn(),
          staffUserIds: jest.fn(),
        },
      },
      { provide: getRepositoryToken(RefreshToken), useValue: refreshTokens },
      {
        provide: getRepositoryToken(ConversationParticipant),
        useValue: {
          find: jest.fn().mockResolvedValue([]),
          manager: { findOne: jest.fn().mockResolvedValue(null) },
        },
      },
      {
        provide: BlockFilterService,
        useValue: { blockedUserIds: jest.fn().mockResolvedValue(new Set()) },
      },
      { provide: PlatformSettingsService, useValue: platformSettings },
      { provide: MetricsService, useValue: metrics },
      { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      {
        provide: PreferencesService,
        useValue: {
          getMessagingPrivacy: jest.fn().mockResolvedValue({
            shareReadReceipts: true,
            shareTyping: true,
            sharePresence: true,
            whoCanMessage: 'everyone',
          }),
          getMessagingPrivacyForUsers: jest.fn().mockResolvedValue(new Map()),
        },
      },
    ],
  }).compile();
  const gateway = module.get(ChatGateway);
  const roomDisconnectSockets = jest.fn();
  const fetchSockets = jest.fn().mockResolvedValue([]);
  const namespaceIn = jest.fn().mockReturnValue({
    disconnectSockets: roomDisconnectSockets,
    fetchSockets,
    socketsLeave: jest.fn(),
  });
  const disconnectAllSockets = jest.fn();
  // @ts-expect-error assigning the injected namespace for the test
  gateway.namespace = {
    to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    in: namespaceIn,
    disconnectSockets: disconnectAllSockets,
  };
  return {
    gateway,
    presence: module.get(PresenceService),
    verifyAsync,
    refreshTokens,
    platformSettings,
    users,
    metrics,
    connections,
    namespaceIn,
    roomDisconnectSockets,
    fetchSockets,
    disconnectAllSockets,
  };
}

function makeClient(socketId: string, token?: string): FakeClient {
  return {
    id: socketId,
    data: {},
    handshake: { auth: token === undefined ? {} : { token }, headers: {} },
    join: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn(),
    disconnect: jest.fn(),
    connected: true,
  };
}

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function exceptionsOf(client: FakeClient): unknown[] {
  return client.emit.mock.calls
    .filter((call: unknown[]) => call[0] === 'exception')
    .map((call: unknown[]) => call[1]);
}

async function connectMember(
  harness: Harness,
  socketId: string,
  claims: Record<string, unknown> = {},
): Promise<FakeClient> {
  harness.verifyAsync.mockResolvedValueOnce({
    sub: 'u1',
    status: UserStatus.Active,
    exp: nowInSeconds() + 900,
    sid: 'family-1',
    ...claims,
  });
  const client = makeClient(socketId, 'token');
  await harness.gateway.handleConnection(client as never);
  return client;
}

function mintTicket(
  userId: string,
  familyId: string | undefined,
  options: { status?: UserStatus; ttlMs?: number } = {},
): { ticket: string; exp: number } {
  const minted = socketTicketService.mint(
    userId,
    familyId,
    options.status ?? UserStatus.Active,
    options.ttlMs ?? ACCESS_TTL_MS,
  );
  return {
    ticket: minted.ticket,
    exp: Math.floor((Date.now() + (options.ttlMs ?? ACCESS_TTL_MS)) / 1000),
  };
}

describe('ChatGateway lifecycle pins', () => {
  let harness: Harness;

  beforeEach(async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    });
    jest.setSystemTime(START);
    harness = await createHarness();
  });

  afterEach(() => {
    harness.gateway.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('handshake', () => {
    it('admits a member and keeps exactly userId, exp, sessionId and the expiry timer on client.data', async () => {
      const client = await connectMember(harness, 'socket-one');

      expect(Object.keys(client.data).sort()).toEqual([
        'exp',
        'expiryTimer',
        'sessionId',
        'userId',
      ]);
      expect(client.data.userId).toBe('u1');
      expect(client.data.exp).toBe(nowInSeconds() + 900);
      expect(client.data.sessionId).toBe('family-1');
      expect(client.join).toHaveBeenCalledWith('user:u1');
      expect(
        harness.metrics.incrementWebsocketConnections,
      ).toHaveBeenCalledTimes(1);
      expect(harness.presence.isOnline('u1')).toBe(true);
      expect(client.emit).toHaveBeenCalledWith('presence:snapshot', {
        online: [],
      });
      expect(client.disconnect).not.toHaveBeenCalled();
      // Chat reads the live user row on every handshake, lockdown or not.
      expect(harness.users.findById).toHaveBeenCalledTimes(1);
      expect(harness.users.findById).toHaveBeenCalledWith('u1');
    });

    it('stores no sessionId for a token minted before the sid claim and reads no family', async () => {
      const client = await connectMember(harness, 'socket-legacy', {
        sid: undefined,
      });

      expect(client.data.userId).toBe('u1');
      expect(client.data.sessionId).toBeUndefined();
      expect(harness.refreshTokens.exists).not.toHaveBeenCalled();
    });

    const refusals: Array<
      [string, (current: Harness) => FakeClient, Record<string, unknown>]
    > = [
      [
        'a missing token',
        () => makeClient('socket-refused'),
        { status: 'error', code: 'UNAUTHORIZED', message: 'Unauthorized' },
      ],
      [
        'a token that fails verification',
        (current) => {
          current.verifyAsync.mockRejectedValueOnce(new Error('jwt expired'));
          return makeClient('socket-refused', 'stale');
        },
        { status: 'error', code: 'UNAUTHORIZED', message: 'Unauthorized' },
      ],
      [
        'claims of a suspended member',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Suspended,
            exp: nowInSeconds() + 900,
          });
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'SESSION_REVOKED', message: 'Unauthorized' },
      ],
      [
        'a signed-out family',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
            sid: 'family-gone',
          });
          current.refreshTokens.exists.mockResolvedValueOnce(false);
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'SESSION_REVOKED', message: 'Unauthorized' },
      ],
      [
        'a sid claim that is not a string',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
            sid: 42,
          });
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'UNAUTHORIZED', message: 'Unauthorized' },
      ],
      [
        'a lockdown for a member',
        (current) => {
          current.platformSettings.get.mockResolvedValueOnce({
            lockdownEnabled: true,
            lockdownAllowsModerators: false,
            lockdownMessage: 'Back soon',
          });
          current.users.findById.mockResolvedValueOnce({
            id: 'u1',
            role: UserRole.Member,
            status: UserStatus.Active,
          });
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
          });
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ],
      [
        'a banned member whose token still claims Active',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
          });
          current.users.findById.mockResolvedValueOnce({
            id: 'u1',
            role: UserRole.Member,
            status: UserStatus.Suspended,
          });
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'SESSION_REVOKED', message: 'Unauthorized' },
      ],
      [
        'a deactivated member whose token still claims Active',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
          });
          current.users.findById.mockResolvedValueOnce({
            id: 'u1',
            role: UserRole.Member,
            status: UserStatus.Deactivated,
          });
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'SESSION_REVOKED', message: 'Unauthorized' },
      ],
      [
        'a deleted member whose token still claims Active',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
          });
          current.users.findById.mockResolvedValueOnce(null);
          return makeClient('socket-refused', 'token');
        },
        { status: 'error', code: 'UNAUTHORIZED', message: 'Unauthorized' },
      ],
      [
        'a user row lookup that fails',
        (current) => {
          current.verifyAsync.mockResolvedValueOnce({
            sub: 'u1',
            status: UserStatus.Active,
            exp: nowInSeconds() + 900,
          });
          current.users.findById.mockRejectedValueOnce(new Error('db down'));
          return makeClient('socket-refused', 'token');
        },
        {
          status: 'error',
          code: 'SERVER_ERROR',
          message: 'Internal server error',
        },
      ],
    ];

    it.each(refusals)(
      'refuses %s with its frame, sets no credential field and joins no room',
      async (_label, clientOf, expectedFrame) => {
        const client = clientOf(harness);

        await harness.gateway.handleConnection(client as never);

        expect(exceptionsOf(client)).toEqual([expectedFrame]);
        expect(client.disconnect).toHaveBeenCalledWith(true);
        expect(client.data.userId).toBeUndefined();
        expect(client.join).not.toHaveBeenCalled();
        expect(
          harness.metrics.incrementWebsocketConnections,
        ).not.toHaveBeenCalled();
      },
    );

    it('meters the handshake on the verified user before the claims checks, so refused claims spend the bucket', async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        harness.verifyAsync.mockResolvedValueOnce({
          sub: 'u1',
          status: UserStatus.Suspended,
          exp: nowInSeconds() + 900,
        });
        await harness.gateway.handleConnection(
          makeClient(`socket-suspended-${attempt}`, 'token') as never,
        );
      }

      const client = await connectMember(harness, 'socket-active');

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'RATE_LIMITED',
          message: 'You are reconnecting too quickly',
        },
      ]);
      expect(client.data.userId).toBeUndefined();
    });

    it('marks isExpiring before the TOKEN_EXPIRED frame when the token exp passes', async () => {
      const client = await connectMember(harness, 'socket-one', {
        exp: nowInSeconds() + 60,
      });
      let isExpiringAtFrame: unknown;
      client.emit.mockImplementation((event: string) => {
        if (event === 'exception') isExpiringAtFrame = client.data.isExpiring;
      });

      jest.advanceTimersByTime(59_999);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(isExpiringAtFrame).toBe(true);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('drops at once with isExpiring when the exp passed during the checks and marks no presence', async () => {
      const client = await connectMember(harness, 'socket-stale', {
        exp: nowInSeconds(),
      });

      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.data.isExpiring).toBe(true);
      expect(client.data.userId).toBe('u1');
      expect(harness.presence.isOnline('u1')).toBe(false);
    });
  });

  describe('session:reauth', () => {
    it('acks a renewal with ok and the new exp only, and moves exp, sessionId and the drop', async () => {
      const client = await connectMember(harness, 'socket-one', {
        exp: nowInSeconds() + 60,
      });
      jest.advanceTimersByTime(30_000);
      const { ticket, exp } = mintTicket('u1', 'family-renewed');

      const ack = await harness.gateway.handleReauth(client as never, {
        ticket,
      });

      expect(ack).toEqual({ ok: true, exp });
      expect(client.data.exp).toBe(exp);
      expect(client.data.sessionId).toBe('family-renewed');
      jest.advanceTimersByTime(60_000);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(exp * 1000 - Date.now());
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.data.isExpiring).toBe(true);
    });

    it('acks a ticket minted with no family by clearing sessionId', async () => {
      const client = await connectMember(harness, 'socket-one');
      const { ticket } = mintTicket('u1', undefined);

      const ack = await harness.gateway.handleReauth(client as never, {
        ticket,
      });

      expect(ack.ok).toBe(true);
      expect(client.data.sessionId).toBeUndefined();
    });

    const reauthRefusals: Array<
      [
        string,
        (current: Harness) => { ticket?: string; token?: string },
        string,
      ]
    > = [
      [
        'a ticket nobody minted',
        () => ({ ticket: 'qp_st_unknown' }),
        'UNAUTHORIZED',
      ],
      [
        "another member's ticket",
        () => ({ ticket: mintTicket('someone-else', undefined).ticket }),
        'UNAUTHORIZED',
      ],
      [
        'a ticket minted while suspended',
        () => ({
          ticket: mintTicket('u1', undefined, { status: UserStatus.Suspended })
            .ticket,
        }),
        'SESSION_REVOKED',
      ],
      [
        'a signed-out family',
        (current) => {
          current.refreshTokens.exists.mockResolvedValueOnce(false);
          return { ticket: mintTicket('u1', 'family-gone').ticket };
        },
        'SESSION_REVOKED',
      ],
      [
        'a member banned since the handshake',
        (current) => {
          current.users.findById.mockResolvedValueOnce({
            id: 'u1',
            role: UserRole.Member,
            status: UserStatus.Suspended,
          });
          return { ticket: mintTicket('u1', 'family-1').ticket };
        },
        'SESSION_REVOKED',
      ],
      [
        'a member deleted since the handshake',
        (current) => {
          current.users.findById.mockResolvedValueOnce(null);
          return { ticket: mintTicket('u1', 'family-1').ticket };
        },
        'UNAUTHORIZED',
      ],
      [
        'a token that fails verification',
        (current) => {
          current.verifyAsync.mockRejectedValueOnce(new Error('bad'));
          return { token: 'garbage' };
        },
        'UNAUTHORIZED',
      ],
      [
        'an infrastructure failure',
        (current) => {
          current.refreshTokens.exists.mockRejectedValueOnce(
            new Error('db down'),
          );
          return { ticket: mintTicket('u1', 'family-1').ticket };
        },
        'SERVER_ERROR',
      ],
      [
        'a user row lookup that fails',
        (current) => {
          current.users.findById.mockRejectedValueOnce(new Error('db down'));
          return { ticket: mintTicket('u1', 'family-1').ticket };
        },
        'SERVER_ERROR',
      ],
    ];

    it.each(reauthRefusals)(
      'refuses %s, acks the code and drops with isExpiring and TOKEN_EXPIRED',
      async (_label, payloadOf, expectedCode) => {
        const client = await connectMember(harness, 'socket-one');
        const payload = payloadOf(harness);
        const debugSpy = jest.spyOn(Logger.prototype, 'debug');

        const ack = await harness.gateway.handleReauth(
          client as never,
          payload,
        );

        expect(ack).toEqual({ ok: false, code: expectedCode });
        expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
        expect(client.data.isExpiring).toBe(true);
        expect(client.disconnect).toHaveBeenCalledWith(true);
        expect(debugSpy).toHaveBeenCalledWith(
          expect.stringContaining('WS reauth rejected for u1'),
        );
      },
    );

    it('throws UNAUTHORIZED with no ack for a socket that was never admitted', async () => {
      const client = makeClient('socket-unadmitted', 'token');

      await expect(
        harness.gateway.handleReauth(client as never, {
          ticket: mintTicket('u1', undefined).ticket,
        }),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('acks TOKEN_EXPIRED and drops with isExpiring when the renewed exp already passed', async () => {
      const client = await connectMember(harness, 'socket-one');
      const { ticket } = mintTicket('u1', 'family-1', { ttlMs: 0 });

      const ack = await harness.gateway.handleReauth(client as never, {
        ticket,
      });

      expect(ack).toEqual({ ok: false, code: 'TOKEN_EXPIRED' });
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.data.isExpiring).toBe(true);
    });

    it('acks a renewal for a socket that left while the checks awaited and writes the new credential', async () => {
      const client = await connectMember(harness, 'socket-one');
      const { ticket, exp } = mintTicket('u1', 'family-2');
      harness.refreshTokens.exists.mockImplementationOnce(() => {
        client.connected = false;
        return Promise.resolve(true);
      });

      const ack = await harness.gateway.handleReauth(client as never, {
        ticket,
      });

      expect(ack).toEqual({ ok: true, exp });
      expect(client.data.exp).toBe(exp);
      expect(client.data.sessionId).toBe('family-2');
    });

    it('reads the live user row once on every reauth, lockdown or not', async () => {
      const client = await connectMember(harness, 'socket-one');
      harness.users.findById.mockClear();

      await harness.gateway.handleReauth(client as never, {
        ticket: mintTicket('u1', 'family-1').ticket,
      });

      expect(harness.users.findById).toHaveBeenCalledTimes(1);
      expect(harness.users.findById).toHaveBeenCalledWith('u1');
    });
  });

  describe('session revoked', () => {
    it('drops the member room with no frame for a revocation with no family', async () => {
      await harness.gateway.handleSessionRevoked({ userId: 'u1' });

      expect(harness.namespaceIn).toHaveBeenCalledWith('user:u1');
      expect(harness.roomDisconnectSockets).toHaveBeenCalledWith(true);
      expect(harness.fetchSockets).not.toHaveBeenCalled();
    });

    it('signs out the named family with a frame, drops a socket with no sessionId silently and keeps the rest', async () => {
      const revokedSocket = {
        data: { userId: 'u1', sessionId: 'family-revoked' },
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      const legacySocket = {
        data: { userId: 'u1' },
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      const otherDeviceSocket = {
        data: { userId: 'u1', sessionId: 'family-other' },
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      harness.fetchSockets.mockResolvedValueOnce([
        revokedSocket,
        legacySocket,
        otherDeviceSocket,
      ]);

      await harness.gateway.handleSessionRevoked({
        userId: 'u1',
        sessionId: 'family-revoked',
      });

      expect(harness.namespaceIn).toHaveBeenCalledWith('user:u1');
      expect(revokedSocket.emit).toHaveBeenCalledWith('exception', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: 'This device was signed out',
      });
      expect(revokedSocket.disconnect).toHaveBeenCalledWith(true);
      expect(legacySocket.emit).not.toHaveBeenCalled();
      expect(legacySocket.disconnect).toHaveBeenCalledWith(true);
      expect(otherDeviceSocket.disconnect).not.toHaveBeenCalled();
      expect(harness.roomDisconnectSockets).not.toHaveBeenCalled();
    });

    it('resolves and reports when the room read fails', async () => {
      harness.fetchSockets.mockRejectedValueOnce(new Error('adapter down'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error');

      await expect(
        harness.gateway.handleSessionRevoked({
          userId: 'u1',
          sessionId: 'family-1',
        }),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /^chat-on-session-revoked failed: Error: adapter down/,
        ),
      );
    });

    it('resolves before the namespace is bound', async () => {
      // @ts-expect-error simulating the event arriving before init
      harness.gateway.namespace = undefined;

      await expect(
        harness.gateway.handleSessionRevoked({
          userId: 'u1',
          sessionId: 'family-1',
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('lockdown', () => {
    it("drops every socket with no frame and logs the actor's id", () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');

      harness.gateway.handleLockdownEnabled({ actorId: 'admin-1' });

      expect(harness.disconnectAllSockets).toHaveBeenCalledWith(true);
      expect(warnSpy).toHaveBeenCalledWith(
        'Lockdown enabled by admin-1: disconnecting all live sockets',
      );
    });
  });

  describe('disconnect', () => {
    it('clears the expiry timer so a gone socket is never dropped again', async () => {
      const client = await connectMember(harness, 'socket-one', {
        exp: nowInSeconds() + 60,
      });

      await harness.gateway.handleDisconnect(client as never);
      jest.advanceTimersByTime(120_000);

      expect(client.emit).not.toHaveBeenCalledWith(
        'exception',
        TOKEN_EXPIRED_FRAME,
      );
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('counts nothing down for a socket that was never admitted', async () => {
      const client = makeClient('socket-unadmitted');

      await harness.gateway.handleDisconnect(client as never);

      expect(
        harness.metrics.decrementWebsocketConnections,
      ).not.toHaveBeenCalled();
    });

    it('reports a genuine disconnect offline at once and a planned expiry drop after the grace window', async () => {
      const genuine = await connectMember(harness, 'socket-genuine');
      await harness.gateway.handleDisconnect(genuine as never);
      expect(
        harness.metrics.decrementWebsocketConnections,
      ).toHaveBeenCalledTimes(1);
      expect(harness.presence.isOnline('u1')).toBe(false);

      const planned = await connectMember(harness, 'socket-planned', {
        exp: nowInSeconds() + 1,
      });
      jest.advanceTimersByTime(1_000);
      expect(planned.data.isExpiring).toBe(true);
      await harness.gateway.handleDisconnect(planned as never);
      expect(harness.presence.isOnline('u1')).toBe(true);
      jest.advanceTimersByTime(PRESENCE_GRACE_WINDOW_MS);
      expect(harness.presence.isOnline('u1')).toBe(false);
    });
  });

  describe('idle bucket sweep', () => {
    it('sweeps every bucket and the mailbox typing aggregator on the interval, until destroyed', () => {
      const sweepSpy = jest.spyOn(TokenBucketLimiter.prototype, 'sweepIdle');
      const typingSweepSpy = jest.spyOn(
        MailboxTypingAggregator.prototype,
        'sweep',
      );
      harness.gateway.onModuleInit();

      jest.advanceTimersByTime(IDLE_BUCKET_SWEEP_INTERVAL_MS);

      expect(sweepSpy).toHaveBeenCalledTimes(CHAT_BUCKET_COUNT);
      expect(typingSweepSpy).toHaveBeenCalledWith(
        START + IDLE_BUCKET_SWEEP_INTERVAL_MS,
      );
      harness.gateway.onModuleDestroy();
      sweepSpy.mockClear();
      jest.advanceTimersByTime(IDLE_BUCKET_SWEEP_INTERVAL_MS);
      expect(sweepSpy).not.toHaveBeenCalled();
    });
  });
});
