/**
 * The gateway lifecycle through its own interface: a fake Socket profile,
 * fake collaborators, a fake namespace and fake timers. The per-gateway pins
 * (`vj.gateway.lifecycle.spec.ts`, `quizshow.gateway.lifecycle.spec.ts`)
 * cover each real profile end to end.
 */
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import type { Repository } from 'typeorm';
import type { RefreshToken } from '../auth/entities/refresh-token.entity';
import { socketTicketService } from '../auth/socket-ticket.service';
import {
  buildChatWsErrorFrame,
  ChatWsException,
  type ChatWsErrorCode,
} from '../chat/ws-error';
import { TokenBucketLimiter } from '../chat/ws-rate-limiter';
import { DEFAULT_LOCKDOWN_MESSAGE } from '../common/lockdown.constants';
import type { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { MAX_SET_TIMEOUT_DELAY_MS } from './chained-expiry';
import { GatewayLifecycle } from './gateway-lifecycle';
import type {
  GatewayLifecyclePorts,
  GatewaySocketProfile,
  LifecycleSocket,
  LifecycleSocketData,
  ReauthDrop,
} from './gateway-lifecycle.types';
import { withServerNow } from './server-now';

const MEMBER_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const START = Date.UTC(2026, 11, 4, 12, 0, 0);

interface TestSocketData extends LifecycleSocketData {
  checkedAt?: number;
  isDevice?: boolean;
  isGated?: boolean;
  ceilingExp?: number;
  isPicked?: boolean;
  /** Where the member-room revoke options keep the family. */
  roomFamilyId?: string;
}

type TestLimiterName = 'perSocket' | 'perMember';

interface TestRefusal {
  ok: false;
  code: 'test_refused';
}

interface FakeClient {
  id: string;
  connected: boolean;
  handshake: {
    auth: { token?: string; deviceTicket?: string };
    headers: Record<string, string | undefined>;
  };
  data: TestSocketData;
  emit: jest.Mock;
  disconnect: jest.Mock;
}

interface Harness {
  lifecycle: GatewayLifecycle<TestSocketData, TestLimiterName, TestRefusal>;
  profile: GatewaySocketProfile<TestSocketData, TestLimiterName, TestRefusal>;
  sockets: Map<string, FakeClient>;
  namespace: { sockets: Map<string, FakeClient>; disconnectSockets: jest.Mock };
  roleByUserId: Map<string, UserRole>;
  lockdown: {
    lockdownEnabled: boolean;
    lockdownAllowsModerators: boolean;
    lockdownMessage: string;
  };
  platformSettings: { get: jest.Mock };
  refreshTokens: { exists: jest.Mock };
  logger: Logger;
  onLostAccess: jest.Mock;
  afterSweep: jest.Mock;
}

function reauthDropOf(
  overrides: Partial<Record<ChatWsErrorCode, ReauthDrop>>,
): Record<ChatWsErrorCode, ReauthDrop> {
  return {
    UNAUTHORIZED: 'expiredCredential',
    TOKEN_EXPIRED: 'expiredCredential',
    SESSION_REVOKED: 'expiredCredential',
    PLATFORM_LOCKED: 'expiredCredential',
    RATE_LIMITED: 'expiredCredential',
    FORBIDDEN: 'expiredCredential',
    NOT_FOUND: 'expiredCredential',
    BAD_REQUEST: 'expiredCredential',
    SERVER_ERROR: 'expiredCredential',
    ...overrides,
  };
}

function createHarness(
  profileParts: Partial<
    GatewaySocketProfile<TestSocketData, TestLimiterName, TestRefusal>
  > = {},
): Harness {
  const sockets = new Map<string, FakeClient>();
  const namespace = { sockets, disconnectSockets: jest.fn() };
  const roleByUserId = new Map<string, UserRole>([
    [ADMIN_USER_ID, UserRole.Admin],
  ]);
  const lockdown = {
    lockdownEnabled: false,
    lockdownAllowsModerators: false,
    lockdownMessage: '',
  };
  const platformSettings = {
    get: jest.fn(() => Promise.resolve({ ...lockdown })),
  };
  const refreshTokens = { exists: jest.fn(() => Promise.resolve(true)) };
  const users = {
    findOne: jest.fn((options: { where: { id: string } }) =>
      Promise.resolve({
        id: options.where.id,
        role: roleByUserId.get(options.where.id) ?? UserRole.Member,
        status: UserStatus.Active,
      }),
    ),
  };
  const jwt = {
    verifyAsync: jest.fn((token: string) =>
      Promise.resolve({
        sub: token,
        status: UserStatus.Active,
        exp: Math.floor(Date.now() / 1000) + 900,
        sid: `family-${token}`,
      }),
    ),
  };
  const logger = new Logger('TestGateway');
  const onLostAccess = jest.fn();
  const afterSweep = jest.fn();
  const profile: GatewaySocketProfile<
    TestSocketData,
    TestLimiterName,
    TestRefusal
  > = {
    rates: {
      handshake: { capacity: 2, refillPerSecond: 0.1 },
      reauth: { capacity: 2, refillPerSecond: 0.1 },
    },
    limiters: {
      perSocket: {
        rate: { capacity: 1, refillPerSecond: 0.1 },
        keyedBy: 'socket',
      },
      perMember: {
        rate: { capacity: 1, refillPerSecond: 0.1 },
        keyedBy: 'member',
      },
    },
    sweep: { intervalMs: 60_000, afterSweep },
    credentialOf: (client) => {
      const deviceTicket = (
        client.handshake.auth as { deviceTicket?: string } | undefined
      )?.deviceTicket;
      return deviceTicket === undefined
        ? { kind: 'memberSession' }
        : { kind: 'deviceTicket', ticket: deviceTicket };
    },
    verifyDeviceTicket: (ticket) => {
      if (ticket !== 'good-ticket') {
        throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
      }
      return {
        limiterKey: 'device:pairing',
        lockoutRole: UserRole.Member,
        exp: Math.floor(Date.now() / 1000) + 60,
        mark: (data) => {
          data.isDevice = true;
        },
        unmark: (data) => {
          data.isDevice = undefined;
        },
      };
    },
    checkMember: (_user, _moment, _client, checkStartedAt) =>
      Promise.resolve((data: TestSocketData) => {
        data.checkedAt = checkStartedAt;
      }),
    lockoutOrder: 'settingsBeforeAdmin',
    reauthDrop: reauthDropOf({}),
    onLostAccess,
    connectionCeilingOf: (data) => data.ceilingExp ?? data.exp ?? 0,
    lockdownDrop: { kind: 'everySocket', logLine: 'Lockdown: every socket' },
    logLines: {
      handshakeRefused: (frame, socketId) =>
        `Test handshake refused: ${frame.code} socket ${socketId}`,
      handshakeFailed: (socketId) => `Test handshake failed: ${socketId}`,
      reauthRefused: (code, userId, socketId) =>
        `Test reauth refused: ${code} ${userId} ${socketId}`,
    },
    errorReportKeys: {
      sessionRevoked: 'test-on-session-revoked',
      lockdownEnabled: 'test-on-lockdown-enabled',
    },
    ...profileParts,
  };
  const lifecycle = new GatewayLifecycle(profile, {
    jwt: jwt as unknown as JwtService,
    config: { getOrThrow: () => 'secret' } as unknown as ConfigService,
    users: users as unknown as Repository<User>,
    refreshTokens: refreshTokens as unknown as Repository<RefreshToken>,
    platformSettings: platformSettings as unknown as PlatformSettingsService,
    logger,
    namespace: () => namespace as unknown as Namespace,
  });
  return {
    lifecycle,
    profile,
    sockets,
    namespace,
    roleByUserId,
    lockdown,
    platformSettings,
    refreshTokens,
    logger,
    onLostAccess,
    afterSweep,
  };
}

/** A second lifecycle over the harness's profile and collaborators, with a
 *  member token whose claims the test names and any port replaced. */
function lifecycleOver(
  harness: Harness,
  claims: { exp: number },
  ports: Partial<GatewayLifecyclePorts> = {},
): GatewayLifecycle<TestSocketData, TestLimiterName, TestRefusal> {
  const jwt = {
    verifyAsync: jest.fn((token: string) =>
      Promise.resolve({
        sub: token,
        status: UserStatus.Active,
        exp: claims.exp,
        sid: `family-${token}`,
      }),
    ),
  };
  const users = {
    findOne: jest.fn(() =>
      Promise.resolve({
        id: MEMBER_USER_ID,
        role: UserRole.Member,
        status: UserStatus.Active,
      }),
    ),
  };
  return new GatewayLifecycle(harness.profile, {
    jwt: jwt as unknown as JwtService,
    config: { getOrThrow: () => 'secret' } as unknown as ConfigService,
    users: users as unknown as Repository<User>,
    refreshTokens: harness.refreshTokens as unknown as Repository<RefreshToken>,
    platformSettings:
      harness.platformSettings as unknown as PlatformSettingsService,
    logger: harness.logger,
    namespace: () => harness.namespace as unknown as Namespace,
    ...ports,
  });
}

function makeClient(
  harness: Harness,
  socketId: string,
  auth: { token?: string; deviceTicket?: string },
): FakeClient {
  const client: FakeClient = {
    id: socketId,
    connected: true,
    handshake: { auth, headers: {} },
    data: {},
    emit: jest.fn(),
    disconnect: jest.fn(),
  };
  client.disconnect.mockImplementation(() => {
    client.connected = false;
    harness.sockets.delete(socketId);
  });
  harness.sockets.set(socketId, client);
  return client;
}

function asSocket(client: FakeClient): LifecycleSocket<TestSocketData> {
  return client as unknown as LifecycleSocket<TestSocketData>;
}

async function connectMember(
  harness: Harness,
  socketId: string,
  userId: string = MEMBER_USER_ID,
): Promise<FakeClient> {
  const client = makeClient(harness, socketId, { token: userId });
  await harness.lifecycle.connect(asSocket(client));
  return client;
}

function exceptionsOf(client: FakeClient): unknown[] {
  return client.emit.mock.calls
    .filter((call: unknown[]) => call[0] === 'exception')
    .map((call: unknown[]) => call[1]);
}

function mintTicket(userId: string, ttlMs = 15 * 60_000): string {
  return socketTicketService.mint(
    userId,
    `family-${userId}`,
    UserStatus.Active,
    ttlMs,
  ).ticket;
}

describe('GatewayLifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    });
    jest.setSystemTime(START);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('limiter registry', () => {
    it('builds one bucket per declared name', () => {
      const harness = createHarness();

      expect(harness.lifecycle.limiters.perSocket).toBeInstanceOf(
        TokenBucketLimiter,
      );
      expect(harness.lifecycle.limiters.perMember).toBeInstanceOf(
        TokenBucketLimiter,
      );
    });

    it('clears the per-socket buckets and the expiry on release and keeps the member buckets', async () => {
      const harness = createHarness();
      const client = await connectMember(harness, 'socket-one');
      const { perSocket, perMember } = harness.lifecycle.limiters;
      expect(perSocket.tryConsume('socket-one')).toBe(true);
      expect(perMember.tryConsume(MEMBER_USER_ID)).toBe(true);

      harness.lifecycle.release(asSocket(client));

      expect(perSocket.tryConsume('socket-one')).toBe(true);
      expect(perMember.tryConsume(MEMBER_USER_ID)).toBe(false);

      jest.advanceTimersByTime(900_000);
      expect(client.emit).not.toHaveBeenCalled();
    });

    it('sweeps every bucket then runs afterSweep on the interval, until stopped', () => {
      const harness = createHarness();
      const sweepSpy = jest.spyOn(TokenBucketLimiter.prototype, 'sweepIdle');
      harness.lifecycle.startSweeps();

      jest.advanceTimersByTime(60_000);

      expect(sweepSpy).toHaveBeenCalledTimes(4);
      expect(harness.afterSweep).toHaveBeenCalledWith(START + 60_000);
      expect(harness.afterSweep.mock.invocationCallOrder[0]).toBeGreaterThan(
        Math.max(...sweepSpy.mock.invocationCallOrder),
      );
      harness.lifecycle.stopSweeps();
      jest.advanceTimersByTime(120_000);
      expect(sweepSpy).toHaveBeenCalledTimes(4);
    });
  });

  describe('connect', () => {
    it('admits a member and commits the member check after the credential fields', async () => {
      const harness = createHarness();

      const client = await connectMember(harness, 'socket-one');

      expect(await client.data.admission).toBe(MEMBER_USER_ID);
      expect(client.data).toEqual(
        expect.objectContaining({
          userId: MEMBER_USER_ID,
          exp: Math.floor(START / 1000) + 900,
          familyId: `family-${MEMBER_USER_ID}`,
          checkedAt: START,
        }),
      );
    });

    it('refuses a closed credential with its frame, no log line and no token read', async () => {
      const closedFrame = buildChatWsErrorFrame('NOT_FOUND', 'Closed');
      const harness = createHarness({
        credentialOf: () => ({ kind: 'closed', frame: closedFrame }),
      });
      const debugSpy = jest.spyOn(Logger.prototype, 'debug');

      const client = await connectMember(harness, 'socket-one');

      expect(exceptionsOf(client)).toEqual([closedFrame]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(debugSpy).not.toHaveBeenCalled();
    });

    it("logs and sends a member check's refusal frame with its domain code", async () => {
      const harness = createHarness({
        checkMember: () =>
          Promise.reject(
            new ChatWsException('FORBIDDEN', 'No access', undefined, 'no_x'),
          ),
      });
      const debugSpy = jest.spyOn(Logger.prototype, 'debug');

      const client = await connectMember(harness, 'socket-one');

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'FORBIDDEN',
          message: 'No access',
          domainCode: 'no_x',
        },
      ]);
      expect(debugSpy).toHaveBeenCalledWith(
        'Test handshake refused: FORBIDDEN socket socket-one',
      );
      expect(harness.platformSettings.get).not.toHaveBeenCalled();
    });

    it('admits a device ticket with its mark, its bucket key and its exp', async () => {
      const harness = createHarness();
      const client = makeClient(harness, 'socket-device', {
        deviceTicket: 'good-ticket',
      });

      await harness.lifecycle.connect(asSocket(client));

      expect(await client.data.admission).toBeNull();
      expect(client.data.isDevice).toBe(true);
      expect(client.data.userId).toBeUndefined();
      jest.advanceTimersByTime(60_000);
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });

    it('meters device handshakes on the profile key', async () => {
      const harness = createHarness();
      for (const socketId of ['device-one', 'device-two']) {
        const client = makeClient(harness, socketId, {
          deviceTicket: 'good-ticket',
        });
        await harness.lifecycle.connect(asSocket(client));
      }
      const third = makeClient(harness, 'device-three', {
        deviceTicket: 'good-ticket',
      });

      await harness.lifecycle.connect(asSocket(third));

      expect(exceptionsOf(third)).toEqual([
        expect.objectContaining({ code: 'RATE_LIMITED' }),
      ]);
    });

    it('refuses a device ticket when the profile reads none', async () => {
      const harness = createHarness({ verifyDeviceTicket: undefined });
      const client = makeClient(harness, 'socket-device', {
        deviceTicket: 'good-ticket',
      });

      await harness.lifecycle.connect(asSocket(client));

      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'UNAUTHORIZED' }),
      ]);
    });

    it('reads the settings for an Admin with settingsBeforeAdmin and skips them with adminBeforeSettings', async () => {
      const readFirst = createHarness();
      await connectMember(readFirst, 'socket-admin', ADMIN_USER_ID);
      expect(readFirst.platformSettings.get).toHaveBeenCalledTimes(1);

      const adminFirst = createHarness({ lockoutOrder: 'adminBeforeSettings' });
      await connectMember(adminFirst, 'socket-admin', ADMIN_USER_ID);
      expect(adminFirst.platformSettings.get).not.toHaveBeenCalled();
    });

    it('refuses a member during a lockdown with the default message', async () => {
      const harness = createHarness();
      harness.lockdown.lockdownEnabled = true;

      const client = await connectMember(harness, 'socket-one');

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'PLATFORM_LOCKED',
          message: DEFAULT_LOCKDOWN_MESSAGE,
        },
      ]);
    });
  });

  describe('expiry', () => {
    it('clears a pending leg before arming a new one', async () => {
      const harness = createHarness();
      const client = await connectMember(harness, 'socket-one');

      expect(
        harness.lifecycle.armExpiry(
          asSocket(client),
          Math.floor(START / 1000) + 1800,
        ),
      ).toBe(true);
      jest.advanceTimersByTime(900_000);

      expect(client.emit).not.toHaveBeenCalled();
      jest.advanceTimersByTime(900_000);
      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'TOKEN_EXPIRED', message: 'Token expired' },
      ]);
    });

    it('chains legs past the longest timer delay', async () => {
      const harness = createHarness();
      const client = await connectMember(harness, 'socket-one');
      const fortyDaysInMilliseconds = 40 * 24 * 60 * 60 * 1000;
      harness.lifecycle.armExpiry(
        asSocket(client),
        (START + fortyDaysInMilliseconds) / 1000,
      );

      jest.advanceTimersByTime(MAX_SET_TIMEOUT_DELAY_MS);
      expect(client.emit).not.toHaveBeenCalled();
      jest.advanceTimersByTime(
        fortyDaysInMilliseconds - MAX_SET_TIMEOUT_DELAY_MS,
      );
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('drops now and answers false for an exp already passed', async () => {
      const harness = createHarness();
      const client = await connectMember(harness, 'socket-one');

      expect(
        harness.lifecycle.armExpiry(asSocket(client), Math.floor(START / 1000)),
      ).toBe(false);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('leaves no userId, exp or familyId on a socket whose token exp passed during the handshake', async () => {
      const harness = createHarness();
      const lifecycle = lifecycleOver(harness, {
        exp: Math.floor(Date.now() / 1000),
      });
      const client = makeClient(harness, 'socket-stale', {
        token: MEMBER_USER_ID,
      });

      await lifecycle.connect(asSocket(client));

      expect(await client.data.admission).toBeNull();
      expect(client.data.userId).toBeUndefined();
      expect(client.data.exp).toBeUndefined();
      expect(client.data.familyId).toBeUndefined();
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });

    it('leaves no exp or device mark on a device socket whose ticket exp passed during the handshake', async () => {
      const harness = createHarness({
        verifyDeviceTicket: () => ({
          limiterKey: 'device:pairing',
          lockoutRole: UserRole.Member,
          exp: Math.floor(Date.now() / 1000),
          mark: (data) => {
            data.isDevice = true;
          },
          unmark: (data) => {
            data.isDevice = undefined;
          },
        }),
      });
      const client = makeClient(harness, 'socket-device', {
        deviceTicket: 'good-ticket',
      });

      await harness.lifecycle.connect(asSocket(client));

      expect(client.data.isDevice).toBeUndefined();
      expect(client.data.exp).toBeUndefined();
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('reauth', () => {
    it('answers the gate refusal and drops with TOKEN_EXPIRED before redeeming', async () => {
      const refusal: TestRefusal = { ok: false, code: 'test_refused' };
      const harness = createHarness({
        reauthGate: (client) => (client.data.isGated ? refusal : null),
      });
      const client = await connectMember(harness, 'socket-one');
      client.data.isGated = true;
      const ticket = mintTicket(MEMBER_USER_ID);

      const answer = await harness.lifecycle.reauth(asSocket(client), ticket);

      expect(answer).toBe(refusal);
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
      expect(socketTicketService.redeem(ticket, MEMBER_USER_ID)).not.toBeNull();
    });

    it.each([
      ['expiredCredential', 'TOKEN_EXPIRED'],
      ['refusalFrame', 'PLATFORM_LOCKED'],
    ] as const)(
      'ends a PLATFORM_LOCKED reauth the %s way',
      async (drop, expectedFrameCode) => {
        const harness = createHarness({
          reauthDrop: reauthDropOf({ PLATFORM_LOCKED: drop }),
        });
        const client = await connectMember(harness, 'socket-one');
        harness.lockdown.lockdownEnabled = true;

        const answer = await harness.lifecycle.reauth(
          asSocket(client),
          mintTicket(MEMBER_USER_ID),
        );

        expect(answer).toEqual({ ok: false, code: 'PLATFORM_LOCKED' });
        expect(exceptionsOf(client)).toEqual([
          expect.objectContaining({ code: expectedFrameCode }),
        ]);
      },
    );

    it('hands a lostAccess refusal to the profile and sends nothing itself', async () => {
      const harness = createHarness({
        reauthDrop: reauthDropOf({ FORBIDDEN: 'lostAccess' }),
      });
      const client = await connectMember(harness, 'socket-one');
      harness.profile.checkMember = () =>
        Promise.reject(new ChatWsException('FORBIDDEN', 'No access'));
      const debugSpy = jest.spyOn(Logger.prototype, 'debug');

      const answer = await harness.lifecycle.reauth(
        asSocket(client),
        mintTicket(MEMBER_USER_ID),
      );

      expect(answer).toEqual({ ok: false, code: 'FORBIDDEN' });
      expect(harness.onLostAccess).toHaveBeenCalledWith(client);
      expect(client.emit).not.toHaveBeenCalled();
      expect(debugSpy).toHaveBeenCalledWith(
        `Test reauth refused: FORBIDDEN ${MEMBER_USER_ID} socket-one`,
      );
    });

    it('renews at the connection ceiling and commits the member check', async () => {
      const harness = createHarness();
      const client = await connectMember(harness, 'socket-one');
      const ceiling = Math.floor(START / 1000) + 300;
      client.data.ceilingExp = ceiling;
      jest.advanceTimersByTime(5_000);

      const answer = await harness.lifecycle.reauth(
        asSocket(client),
        mintTicket(MEMBER_USER_ID),
      );

      expect(answer).toEqual({ ok: true, exp: ceiling });
      expect(client.data.checkedAt).toBe(START + 5_000);
      jest.advanceTimersByTime(ceiling * 1000 - Date.now());
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });

    it('answers the ceiling refusal when the ceiling already passed', async () => {
      const refusal: TestRefusal = { ok: false, code: 'test_refused' };
      const harness = createHarness({ ceilingPassedRefusal: () => refusal });
      const client = await connectMember(harness, 'socket-one');
      client.data.ceilingExp = Math.floor(START / 1000);

      const answer = await harness.lifecycle.reauth(
        asSocket(client),
        mintTicket(MEMBER_USER_ID),
      );

      expect(answer).toBe(refusal);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('stamps serverNow on an answer', () => {
      expect(withServerNow({ ok: true, exp: 5 })).toEqual({
        ok: true,
        exp: 5,
        serverNow: START,
      });
    });
  });

  describe('event drops', () => {
    it('signs out a named device and drops a pre-claim socket silently', async () => {
      const harness = createHarness();
      const named = await connectMember(harness, 'socket-named');
      const preClaim = await connectMember(harness, 'socket-pre-claim');
      preClaim.data.familyId = undefined;

      harness.lifecycle.dropRevokedSessions({
        userId: MEMBER_USER_ID,
        sessionId: `family-${MEMBER_USER_ID}`,
      });

      expect(exceptionsOf(named)).toEqual([
        {
          status: 'error',
          code: 'SESSION_REVOKED',
          message: 'This device was signed out',
        },
      ]);
      expect(preClaim.emit).not.toHaveBeenCalled();
      expect(preClaim.disconnect).toHaveBeenCalledWith(true);
    });

    it('reports a failed revoke scan under the profile key', () => {
      const harness = createHarness();
      const errorSpy = jest.spyOn(Logger.prototype, 'error');
      harness.namespace.sockets.values = () => {
        throw new Error('broken');
      };

      harness.lifecycle.dropRevokedSessions({ userId: MEMBER_USER_ID });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^test-on-session-revoked failed: Error: broken/),
      );
    });

    it('disconnects every socket at once for an everySocket lockdown', async () => {
      const harness = createHarness();
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');

      const dropping = harness.lifecycle.dropForLockdown();

      expect(harness.namespace.disconnectSockets).toHaveBeenCalledWith(true);
      expect(warnSpy).toHaveBeenCalledWith('Lockdown: every socket');
      await dropping;
    });

    it('drops the matching sockets with PLATFORM_LOCKED and the message', async () => {
      const harness = createHarness({
        lockdownDrop: {
          kind: 'matchingSockets',
          isDropped: (data) => data.isPicked === true,
          logLine: (droppedCount) => `Lockdown: ${droppedCount} picked`,
        },
      });
      const picked = await connectMember(harness, 'socket-picked');
      picked.data.isPicked = true;
      const kept = await connectMember(harness, 'socket-kept');
      harness.lockdown.lockdownMessage = 'Back soon';
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');

      await harness.lifecycle.dropForLockdown();

      expect(exceptionsOf(picked)).toEqual([
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ]);
      expect(kept.disconnect).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith('Lockdown: 1 picked');
      expect(harness.namespace.disconnectSockets).not.toHaveBeenCalled();
    });
  });

  describe('options for a gateway that keeps its own handshake (chat)', () => {
    function withMemberRoom(harness: Harness): {
      roomIn: jest.Mock;
      roomDisconnectSockets: jest.Mock;
      fetchSockets: jest.Mock;
    } {
      const roomDisconnectSockets = jest.fn();
      const fetchSockets = jest.fn().mockResolvedValue([]);
      const roomIn = jest.fn().mockReturnValue({
        disconnectSockets: roomDisconnectSockets,
        fetchSockets,
      });
      Object.assign(harness.namespace, { in: roomIn });
      return { roomIn, roomDisconnectSockets, fetchSockets };
    }

    const memberRoomRevoke = {
      roomOf: (userId: string) => `user:${userId}`,
      familyIdOf: (data: TestSocketData) => data.roomFamilyId,
    };

    it('runs beforeExpiredCredentialDrop on the socket data before the TOKEN_EXPIRED frame', async () => {
      const harness = createHarness({
        beforeExpiredCredentialDrop: (data) => {
          data.isGated = true;
        },
      });
      const client = await connectMember(harness, 'socket-one');
      let isGatedAtFrame: boolean | undefined;
      client.emit.mockImplementation(() => {
        isGatedAtFrame = client.data.isGated;
      });

      harness.lifecycle.dropForExpiredCredential(asSocket(client));

      expect(isGatedAtFrame).toBe(true);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('leaves the socket data alone on the expiry drop when the profile names no hook', async () => {
      const harness = createHarness();
      const client = await connectMember(harness, 'socket-one');
      const dataBefore = { ...client.data };

      harness.lifecycle.dropForExpiredCredential(asSocket(client));

      expect(client.data).toEqual(dataBefore);
    });

    it('drops the member room with no frame for a revocation with no family', async () => {
      const harness = createHarness({ memberRoomRevoke });
      const room = withMemberRoom(harness);

      await harness.lifecycle.dropRevokedSessionsInMemberRoom({
        userId: MEMBER_USER_ID,
      });

      expect(room.roomIn).toHaveBeenCalledWith(`user:${MEMBER_USER_ID}`);
      expect(room.roomDisconnectSockets).toHaveBeenCalledWith(true);
      expect(room.fetchSockets).not.toHaveBeenCalled();
    });

    it("signs out the room's named family through familyIdOf, drops a socket with none silently and keeps the rest", async () => {
      const harness = createHarness({ memberRoomRevoke });
      const room = withMemberRoom(harness);
      const named = {
        data: { roomFamilyId: 'family-named' },
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      const noFamily = { data: {}, emit: jest.fn(), disconnect: jest.fn() };
      const other = {
        data: { roomFamilyId: 'family-other' },
        emit: jest.fn(),
        disconnect: jest.fn(),
      };
      room.fetchSockets.mockResolvedValueOnce([named, noFamily, other]);

      await harness.lifecycle.dropRevokedSessionsInMemberRoom({
        userId: MEMBER_USER_ID,
        sessionId: 'family-named',
      });

      expect(named.emit).toHaveBeenCalledWith('exception', {
        status: 'error',
        code: 'SESSION_REVOKED',
        message: 'This device was signed out',
      });
      expect(named.disconnect).toHaveBeenCalledWith(true);
      expect(noFamily.emit).not.toHaveBeenCalled();
      expect(noFamily.disconnect).toHaveBeenCalledWith(true);
      expect(other.disconnect).not.toHaveBeenCalled();
      expect(room.roomDisconnectSockets).not.toHaveBeenCalled();
    });

    it('reports a failed room read under the profile key and resolves', async () => {
      const harness = createHarness({ memberRoomRevoke });
      const room = withMemberRoom(harness);
      room.fetchSockets.mockRejectedValueOnce(new Error('adapter down'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error');

      await harness.lifecycle.dropRevokedSessionsInMemberRoom({
        userId: MEMBER_USER_ID,
        sessionId: 'family-named',
      });

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /^test-on-session-revoked failed: Error: adapter down/,
        ),
      );
    });

    it('falls back to the namespace scan when the profile names no member room', async () => {
      const harness = createHarness();
      const named = await connectMember(harness, 'socket-named');

      await harness.lifecycle.dropRevokedSessionsInMemberRoom({
        userId: MEMBER_USER_ID,
        sessionId: `family-${MEMBER_USER_ID}`,
      });

      expect(exceptionsOf(named)).toEqual([
        expect.objectContaining({ code: 'SESSION_REVOKED' }),
      ]);
    });

    it('spends the handshake and reauth buckets through tryConsumeHandshake and tryConsumeReauth', () => {
      const harness = createHarness();

      expect(harness.lifecycle.tryConsumeHandshake('member-key')).toBe(true);
      expect(harness.lifecycle.tryConsumeHandshake('member-key')).toBe(true);
      expect(harness.lifecycle.tryConsumeHandshake('member-key')).toBe(false);
      expect(harness.lifecycle.tryConsumeReauth('member-key')).toBe(true);
      expect(harness.lifecycle.tryConsumeReauth('member-key')).toBe(true);
      expect(harness.lifecycle.tryConsumeReauth('member-key')).toBe(false);
    });

    it.each<[string, unknown, string | null]>([
      ['an absent sid', undefined, null],
      ['an empty sid', '', null],
      ['a sid that is not a string', 42, 'UNAUTHORIZED'],
      ['a revoked family', 'family-gone', 'SESSION_REVOKED'],
    ])('judges %s with assertSessionLive', async (_label, familyId, code) => {
      const harness = createHarness();
      harness.refreshTokens.exists.mockResolvedValueOnce(false);

      const verdict = harness.lifecycle.assertSessionLive(familyId);

      if (code === null) {
        await expect(verdict).resolves.toBeUndefined();
      } else {
        await expect(verdict).rejects.toMatchObject({ code });
      }
    });

    it('refuses a member handshake with SERVER_ERROR when the users port is left out', async () => {
      const harness = createHarness();
      const lifecycle = lifecycleOver(
        harness,
        { exp: Math.floor(Date.now() / 1000) + 900 },
        { users: undefined },
      );
      const client = makeClient(harness, 'socket-one', {
        token: MEMBER_USER_ID,
      });

      const errorSpy = jest.spyOn(Logger.prototype, 'error');

      await lifecycle.connect(asSocket(client));

      expect(await client.data.admission).toBeNull();
      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'SERVER_ERROR',
          message: 'Internal server error',
        },
      ]);
      expect(errorSpy).toHaveBeenCalledWith(
        'Test handshake failed: socket-one: the users port is missing from the gateway lifecycle',
      );
    });
  });
});
