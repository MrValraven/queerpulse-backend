/**
 * Pins the `/vj` socket lifecycle through the gateway's own handlers: the
 * handshake verdicts, the chained expiry timer, `session:reauth`, the
 * session-revoked and lockdown drops, the limiter sweep and the
 * disconnect cleanup of every per-socket limiter. Written before the
 * lifecycle moved into `src/realtime-gateway/`, so it holds the behaviour
 * both before and after that move. A fake namespace and fake timers drive it.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import type { Namespace } from 'socket.io';
import type { Repository } from 'typeorm';
import type { RefreshToken } from '../auth/entities/refresh-token.entity';
import { socketTicketService } from '../auth/socket-ticket.service';
import { TokenBucketLimiter } from '../chat/ws-rate-limiter';
import { DEFAULT_LOCKDOWN_MESSAGE } from '../common/lockdown.constants';
import type { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import type { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { VJ_NOT_ADMIN_MESSAGE } from './vj.constants';
import { VjGateway } from './vj.gateway';
import type { VjSetlistService } from './vj-setlist.service';
import type { VjStageReadsService } from './vj-stage-reads.service';
import { VjStageService } from './vj-stage.service';

const ADMIN_USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER_USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OPERATOR_USER_ID = '99999999-9999-4999-8999-999999999999';
const MODERATOR_OPERATOR_USER_ID = '98989898-9898-4989-8989-989898989898';
const START = Date.UTC(2026, 11, 4, 22, 0, 0);
/** `setTimeout` clamps a longer delay, so the expiry chains legs of this length. */
const LONGEST_TIMER_LEG_MS = 2_147_483_647;
/** Every per-socket bucket the gateway keeps: attach, commands, advance,
 *  status, mix, effects, identify, render mode and clock sync. */
const PER_SOCKET_LIMITER_COUNT = 9;
/** The per-socket buckets plus the handshake and reauth buckets per member. */
const LIMITER_COUNT = 11;
const SWEEP_INTERVAL_MS = 600_000;

type GatewayClient = Parameters<VjGateway['handleConnection']>[0];

interface FakeClient {
  id: string;
  connected: boolean;
  handshake: {
    auth: { token?: string };
    headers: Record<string, string | undefined>;
    issued: number;
  };
  data: Record<string, unknown>;
  emit: jest.Mock;
  join: jest.Mock;
  leave: jest.Mock;
  disconnect: jest.Mock;
}

interface LockdownSettings {
  lockdownEnabled: boolean;
  lockdownAllowsModerators: boolean;
  lockdownMessage: string;
}

interface Harness {
  gateway: VjGateway;
  stages: VjStageService;
  sockets: Map<string, FakeClient>;
  roleByUserId: Map<string, UserRole>;
  statusByUserId: Map<string, UserStatus>;
  lockdown: LockdownSettings;
  platformSettings: { get: jest.Mock };
  users: { findOne: jest.Mock };
  refreshTokens: { exists: jest.Mock };
  jwt: { verifyAsync: jest.Mock };
  claimsOverride: Map<string, Record<string, unknown>>;
}

function createHarness(): Harness {
  const sockets = new Map<string, FakeClient>();
  const namespace = {
    sockets,
    to: () => ({ emit: () => true }),
    disconnectSockets: jest.fn(),
  } as unknown as Namespace;
  const roleByUserId = new Map<string, UserRole>([
    [ADMIN_USER_ID, UserRole.Admin],
    [MEMBER_USER_ID, UserRole.Member],
    [OPERATOR_USER_ID, UserRole.Member],
    [MODERATOR_OPERATOR_USER_ID, UserRole.Moderator],
  ]);
  const statusByUserId = new Map<string, UserStatus>();
  const users = {
    findOne: jest.fn((options: { where: { id: string } }) =>
      Promise.resolve({
        id: options.where.id,
        role: roleByUserId.get(options.where.id) ?? UserRole.Member,
        status: statusByUserId.get(options.where.id) ?? UserStatus.Active,
      }),
    ),
  };
  const refreshTokens = { exists: jest.fn(() => Promise.resolve(true)) };
  const grantHolderIds = new Set([
    OPERATOR_USER_ID,
    MODERATOR_OPERATOR_USER_ID,
  ]);
  const staffRoles = {
    exists: jest.fn((options: { where: { userId: string; role: string }[] }) =>
      Promise.resolve(
        options.where.some(
          (condition) =>
            grantHolderIds.has(condition.userId) &&
            condition.role === 'vj_operator',
        ),
      ),
    ),
  };
  const lockdown: LockdownSettings = {
    lockdownEnabled: false,
    lockdownAllowsModerators: false,
    lockdownMessage: '',
  };
  const platformSettings = {
    get: jest.fn(() => Promise.resolve({ ...lockdown })),
  };
  const claimsOverride = new Map<string, Record<string, unknown>>();
  const jwt = {
    verifyAsync: jest.fn((token: string) =>
      Promise.resolve({
        sub: token,
        status: UserStatus.Active,
        exp: Math.floor(Date.now() / 1000) + 900,
        sid: `family-${token}`,
        ...(claimsOverride.get(token) ?? {}),
      }),
    ),
  };
  const reads = {
    readPackForStage: jest.fn(() => Promise.resolve({ eventId: null })),
    existingClipIds: jest.fn((clipIds: string[]) =>
      Promise.resolve(new Set(clipIds)),
    ),
    clipIdsInPack: jest.fn((_packId: string, clipIds: string[]) =>
      Promise.resolve(new Set(clipIds)),
    ),
    readPackClipForAdvance: jest.fn(() =>
      Promise.resolve({ isFavorite: false }),
    ),
    readSceneLook: jest.fn(() => Promise.resolve(null)),
    readSetlist: jest.fn(() => Promise.resolve(null)),
    readSetlistFollow: jest.fn(() => Promise.resolve(null)),
  };
  const stages = new VjStageService(reads as unknown as VjStageReadsService);
  const gateway = new VjGateway(
    jwt as unknown as JwtService,
    { getOrThrow: () => 'secret' } as unknown as ConfigService,
    stages,
    reads as unknown as VjStageReadsService,
    users as unknown as Repository<User>,
    refreshTokens as unknown as Repository<RefreshToken>,
    staffRoles as unknown as Repository<UserStaffRole>,
    platformSettings as unknown as PlatformSettingsService,
    { updateSetlist: jest.fn() } as unknown as VjSetlistService,
  );
  gateway.namespace = namespace;
  gateway.afterInit();
  return {
    gateway,
    stages,
    sockets,
    roleByUserId,
    statusByUserId,
    lockdown,
    platformSettings,
    users,
    refreshTokens,
    jwt,
    claimsOverride,
  };
}

function makeClient(
  harness: Harness,
  socketId: string,
  token: string | null,
): FakeClient {
  const client: FakeClient = {
    id: socketId,
    connected: true,
    handshake: {
      auth: token === null ? {} : { token },
      headers: {},
      issued: Date.now(),
    },
    data: {},
    emit: jest.fn(),
    join: jest.fn(() => Promise.resolve()),
    leave: jest.fn(() => Promise.resolve()),
    disconnect: jest.fn(),
  };
  client.disconnect.mockImplementation(() => {
    client.connected = false;
    harness.sockets.delete(socketId);
  });
  harness.sockets.set(socketId, client);
  return client;
}

function asClient(client: FakeClient): GatewayClient {
  return client as unknown as GatewayClient;
}

async function connect(
  harness: Harness,
  socketId: string,
  token: string | null = ADMIN_USER_ID,
): Promise<FakeClient> {
  const client = makeClient(harness, socketId, token);
  await harness.gateway.handleConnection(asClient(client));
  return client;
}

function connectOperator(harness: Harness): Promise<FakeClient> {
  return connect(harness, 'socket-operator', OPERATOR_USER_ID);
}

function exceptionsOf(client: FakeClient): unknown[] {
  return client.emit.mock.calls
    .filter((call: unknown[]) => call[0] === 'exception')
    .map((call: unknown[]) => call[1]);
}

function mintTicket(
  userId: string,
  options: { status?: UserStatus; familyId?: string; ttlMs?: number } = {},
): string {
  return socketTicketService.mint(
    userId,
    options.familyId ?? `family-${userId}`,
    options.status ?? UserStatus.Active,
    options.ttlMs ?? 15 * 60_000,
  ).ticket;
}

function flushImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe('VjGateway lifecycle', () => {
  let harness: Harness;

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    });
    jest.setSystemTime(START);
    harness = createHarness();
  });

  afterEach(() => {
    harness.gateway.onModuleDestroy();
    harness.stages.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('handshake', () => {
    it('stores the admission promise before the first await', () => {
      const client = makeClient(harness, 'socket-early', ADMIN_USER_ID);

      const connecting = harness.gateway.handleConnection(asClient(client));

      expect(client.data.admission).toBeInstanceOf(Promise);
      return connecting;
    });

    it('admits an Admin and records the user, credential and access fields', async () => {
      const client = await connect(harness, 'socket-admin');

      expect(await client.data.admission).toBe(ADMIN_USER_ID);
      expect(client.data.userId).toBe(ADMIN_USER_ID);
      expect(client.data.exp).toBe(nowInSeconds() + 900);
      expect(client.data.familyId).toBe(`family-${ADMIN_USER_ID}`);
      expect(client.data.accessCheckedAt).toBe(START);
      expect(client.data.isAdmittedByGrant).toBe(false);
      expect(client.data.expiryTimer).toBeDefined();
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('admits a grant holder through the grant', async () => {
      const client = await connectOperator(harness);

      expect(client.data.userId).toBe(OPERATOR_USER_ID);
      expect(client.data.isAdmittedByGrant).toBe(true);
    });

    it('admits a token minted before the sid claim without a family read', async () => {
      harness.claimsOverride.set(ADMIN_USER_ID, { sid: undefined });
      const client = await connect(harness, 'socket-pre-claim');

      expect(client.data.userId).toBe(ADMIN_USER_ID);
      expect(client.data.familyId).toBeUndefined();
      expect(harness.refreshTokens.exists).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing token', null, () => undefined, 'UNAUTHORIZED'],
      [
        'a token whose signature fails',
        ADMIN_USER_ID,
        (current: Harness) =>
          current.jwt.verifyAsync.mockRejectedValueOnce(new Error('bad')),
        'UNAUTHORIZED',
      ],
      [
        'an inactive claim',
        ADMIN_USER_ID,
        (current: Harness) =>
          current.claimsOverride.set(ADMIN_USER_ID, {
            status: UserStatus.Suspended,
          }),
        'SESSION_REVOKED',
      ],
      [
        'a missing row',
        ADMIN_USER_ID,
        (current: Harness) => current.users.findOne.mockResolvedValueOnce(null),
        'UNAUTHORIZED',
      ],
      [
        'an inactive row',
        ADMIN_USER_ID,
        (current: Harness) =>
          current.statusByUserId.set(ADMIN_USER_ID, UserStatus.Suspended),
        'SESSION_REVOKED',
      ],
      [
        'a signed-out family',
        ADMIN_USER_ID,
        (current: Harness) =>
          current.refreshTokens.exists.mockResolvedValueOnce(false),
        'SESSION_REVOKED',
      ],
      [
        'a sid that is not a string',
        ADMIN_USER_ID,
        (current: Harness) =>
          current.claimsOverride.set(ADMIN_USER_ID, { sid: 42 }),
        'UNAUTHORIZED',
      ],
    ])(
      'refuses %s with the transport code and drops the socket',
      async (_label, token, arrange, expectedCode) => {
        arrange(harness);
        const debugSpy = jest.spyOn(Logger.prototype, 'debug');

        const client = await connect(harness, 'socket-refused', token);

        expect(await client.data.admission).toBeNull();
        expect(exceptionsOf(client)).toEqual([
          expect.objectContaining({ status: 'error', code: expectedCode }),
        ]);
        expect(client.disconnect).toHaveBeenCalledWith(true);
        expect(client.data.userId).toBeUndefined();
        expect(client.data.expiryTimer).toBeUndefined();
        expect(debugSpy).toHaveBeenCalledWith(
          `VJ handshake refused: ${expectedCode} socket socket-refused`,
        );
      },
    );

    it('refuses a member with no VJ access with FORBIDDEN vj_not_admin', async () => {
      const debugSpy = jest.spyOn(Logger.prototype, 'debug');
      const client = await connect(harness, 'socket-member', MEMBER_USER_ID);

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'FORBIDDEN',
          message: VJ_NOT_ADMIN_MESSAGE,
          domainCode: 'vj_not_admin',
        },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(await client.data.admission).toBeNull();
      expect(debugSpy).toHaveBeenCalledWith(
        'VJ handshake refused: FORBIDDEN vj_not_admin (no Admin role or VJ operator grant) socket socket-member',
      );
    });

    it('refuses an infrastructure failure with SERVER_ERROR and an error line', async () => {
      harness.refreshTokens.exists.mockRejectedValueOnce(new Error('db down'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error');

      const client = await connect(harness, 'socket-broken');

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'SERVER_ERROR',
          message: 'Internal server error',
        },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(errorSpy).toHaveBeenCalledWith(
        'VJ handshake failed: SERVER_ERROR socket socket-broken',
      );
    });

    it('meters the handshake per verified user, before the row read, across disconnects', async () => {
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const client = await connect(harness, `socket-${attempt}`);
        harness.gateway.handleDisconnect(asClient(client));
        client.disconnect(true);
      }
      const eleventh = await connect(harness, 'socket-11');

      expect(exceptionsOf(eleventh)).toEqual([
        {
          status: 'error',
          code: 'RATE_LIMITED',
          message: 'You are reconnecting too quickly',
        },
      ]);
      expect(harness.users.findOne).toHaveBeenCalledTimes(10);
      const otherUser = await connectOperator(harness);
      expect(otherUser.disconnect).not.toHaveBeenCalled();
    });

    it('sets nothing on a socket that left while the checks awaited', async () => {
      const client = makeClient(harness, 'socket-gone', ADMIN_USER_ID);
      harness.refreshTokens.exists.mockImplementationOnce(() => {
        client.connected = false;
        return Promise.resolve(true);
      });

      await harness.gateway.handleConnection(asClient(client));

      expect(await client.data.admission).toBeNull();
      expect(client.data.userId).toBeUndefined();
      expect(client.data.expiryTimer).toBeUndefined();
      expect(client.emit).not.toHaveBeenCalled();
    });

    it('drops at once with TOKEN_EXPIRED when exp passed during the checks', async () => {
      harness.claimsOverride.set(ADMIN_USER_ID, { exp: nowInSeconds() });

      const client = await connect(harness, 'socket-stale');

      expect(await client.data.admission).toBeNull();
      expect(client.data.userId).toBeUndefined();
      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'TOKEN_EXPIRED', message: 'Token expired' },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('lockout at the handshake', () => {
    it('admits an Admin during a lockdown without reading the settings', async () => {
      harness.lockdown.lockdownEnabled = true;

      const client = await connect(harness, 'socket-admin');

      expect(client.data.userId).toBe(ADMIN_USER_ID);
      expect(harness.platformSettings.get).not.toHaveBeenCalled();
    });

    it('refuses a grant holder with PLATFORM_LOCKED and the lockdown message', async () => {
      harness.lockdown.lockdownEnabled = true;
      harness.lockdown.lockdownMessage = 'Back soon';

      const client = await connectOperator(harness);

      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('uses the default lockdown message when the message is empty', async () => {
      harness.lockdown.lockdownEnabled = true;

      const client = await connectOperator(harness);

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'PLATFORM_LOCKED',
          message: DEFAULT_LOCKDOWN_MESSAGE,
        },
      ]);
    });

    it('admits a moderator holding the grant when the lockdown allows moderators', async () => {
      harness.lockdown.lockdownEnabled = true;
      harness.lockdown.lockdownAllowsModerators = true;

      const client = await connect(
        harness,
        'socket-moderator',
        MODERATOR_OPERATOR_USER_ID,
      );

      expect(client.data.userId).toBe(MODERATOR_OPERATOR_USER_ID);
    });
  });

  describe('expiry', () => {
    it('drops the socket at exp with TOKEN_EXPIRED', async () => {
      harness.claimsOverride.set(ADMIN_USER_ID, { exp: nowInSeconds() + 60 });
      const client = await connect(harness, 'socket-expiring');

      jest.advanceTimersByTime(59_999);
      expect(client.disconnect).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'TOKEN_EXPIRED', message: 'Token expired' },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('chains timer legs for an exp past the longest setTimeout delay', async () => {
      const fortyDaysInSeconds = 40 * 24 * 60 * 60;
      harness.claimsOverride.set(ADMIN_USER_ID, {
        exp: nowInSeconds() + fortyDaysInSeconds,
      });
      const client = await connect(harness, 'socket-far');

      jest.advanceTimersByTime(1);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(LONGEST_TIMER_LEG_MS);
      expect(client.disconnect).not.toHaveBeenCalled();

      jest.advanceTimersByTime(
        fortyDaysInSeconds * 1000 - LONGEST_TIMER_LEG_MS,
      );
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });
  });

  describe('session:reauth', () => {
    it('acks UNAUTHORIZED with serverNow for a refused handshake', async () => {
      const client = await connect(harness, 'socket-member', MEMBER_USER_ID);

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(MEMBER_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'UNAUTHORIZED',
        serverNow: START,
      });
    });

    it('renews the credential, moves the drop and refreshes the access fields', async () => {
      harness.claimsOverride.set(OPERATOR_USER_ID, {
        exp: nowInSeconds() + 60,
      });
      const client = await connectOperator(harness);
      jest.advanceTimersByTime(10_000);
      const ticket = mintTicket(OPERATOR_USER_ID, {
        familyId: 'family-renewed',
        ttlMs: 15 * 60_000,
      });

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket,
      });

      const renewedExp = Math.floor((START + 10_000 + 15 * 60_000) / 1000);
      expect(ack).toEqual({
        ok: true,
        exp: renewedExp,
        serverNow: START + 10_000,
      });
      expect(client.data.exp).toBe(renewedExp);
      expect(client.data.familyId).toBe('family-renewed');
      expect(client.data.accessCheckedAt).toBe(START + 10_000);
      expect(client.data.isAdmittedByGrant).toBe(true);
      jest.advanceTimersByTime(60_000);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(renewedExp * 1000 - Date.now());
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });

    it('meters reauth per member and refuses the 11th without a drop', async () => {
      const client = await connect(harness, 'socket-admin');
      const otherClient = await connect(harness, 'socket-admin-2');
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const target = attempt % 2 === 0 ? client : otherClient;
        const ack = await harness.gateway.handleReauth(asClient(target), {
          ticket: mintTicket(ADMIN_USER_ID),
        });
        expect(ack.ok).toBe(true);
      }

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(ADMIN_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'RATE_LIMITED',
        serverNow: START,
      });
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it.each([
      ['a ticket nobody minted', () => 'qp_st_unknown', 'UNAUTHORIZED'],
      [
        "another member's ticket",
        () => mintTicket(OPERATOR_USER_ID),
        'UNAUTHORIZED',
      ],
      [
        'a ticket minted while suspended',
        () => mintTicket(ADMIN_USER_ID, { status: UserStatus.Suspended }),
        'SESSION_REVOKED',
      ],
    ])(
      'refuses %s and drops with TOKEN_EXPIRED',
      async (_label, ticketOf, expectedCode) => {
        const client = await connect(harness, 'socket-admin');
        const debugSpy = jest.spyOn(Logger.prototype, 'debug');

        const ack = await harness.gateway.handleReauth(asClient(client), {
          ticket: ticketOf(),
        });

        expect(ack).toEqual({
          ok: false,
          code: expectedCode,
          serverNow: START,
        });
        expect(exceptionsOf(client)).toEqual([
          { status: 'error', code: 'TOKEN_EXPIRED', message: 'Token expired' },
        ]);
        expect(client.disconnect).toHaveBeenCalledWith(true);
        expect(debugSpy).toHaveBeenCalledWith(
          `VJ session:reauth refused: ${expectedCode} user ${ADMIN_USER_ID} socket socket-admin`,
        );
      },
    );

    it('refuses a signed-out family with SESSION_REVOKED and drops with TOKEN_EXPIRED', async () => {
      const client = await connect(harness, 'socket-admin');
      harness.refreshTokens.exists.mockResolvedValueOnce(false);

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(ADMIN_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'SESSION_REVOKED',
        serverNow: START,
      });
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });

    it('refuses an infrastructure failure with SERVER_ERROR and drops with TOKEN_EXPIRED', async () => {
      const client = await connect(harness, 'socket-admin');
      harness.users.findOne.mockRejectedValueOnce(new Error('db down'));

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(ADMIN_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'SERVER_ERROR',
        serverNow: START,
      });
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });

    it('refuses a caller who lost VJ access with FORBIDDEN, then sends vj_not_admin and drops on the next tick', async () => {
      const client = await connect(harness, 'socket-admin');
      harness.roleByUserId.set(ADMIN_USER_ID, UserRole.Member);

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(ADMIN_USER_ID),
      });

      expect(ack).toEqual({ ok: false, code: 'FORBIDDEN', serverNow: START });
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(client.data.hasLostVjAccess).toBe(true);
      await flushImmediate();
      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'FORBIDDEN',
          message: VJ_NOT_ADMIN_MESSAGE,
          domainCode: 'vj_not_admin',
        },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('refuses a grant holder during a lockdown with PLATFORM_LOCKED and drops with the lockdown frame', async () => {
      const client = await connectOperator(harness);
      harness.lockdown.lockdownEnabled = true;
      harness.lockdown.lockdownMessage = 'Back soon';

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(OPERATOR_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'PLATFORM_LOCKED',
        serverNow: START,
      });
      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('arms nothing for a socket that left while the checks awaited', async () => {
      const client = await connect(harness, 'socket-admin');
      const handshakeTimer = client.data.expiryTimer;
      harness.refreshTokens.exists.mockImplementationOnce(() => {
        client.connected = false;
        return Promise.resolve(true);
      });

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(ADMIN_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'TOKEN_EXPIRED',
        serverNow: START,
      });
      expect(client.data.expiryTimer).toBe(handshakeTimer);
    });

    it('drops at once with TOKEN_EXPIRED when the renewed exp already passed', async () => {
      const client = await connect(harness, 'socket-admin');

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(ADMIN_USER_ID, { ttlMs: 0 }),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'TOKEN_EXPIRED',
        serverNow: START,
      });
      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ code: 'TOKEN_EXPIRED' }),
      ]);
    });
  });

  describe('session revoked', () => {
    it('signs out the named device with a frame, drops a pre-claim socket silently and keeps other devices', async () => {
      const revokedDevice = await connect(harness, 'socket-revoked');
      harness.claimsOverride.set(ADMIN_USER_ID, { sid: 'family-other' });
      const otherDevice = await connect(harness, 'socket-other');
      harness.claimsOverride.set(ADMIN_USER_ID, { sid: undefined });
      const preClaimDevice = await connect(harness, 'socket-pre-claim');
      harness.claimsOverride.delete(ADMIN_USER_ID);
      const otherMember = await connect(
        harness,
        'socket-operator',
        OPERATOR_USER_ID,
      );

      harness.gateway.handleSessionRevoked({
        userId: ADMIN_USER_ID,
        sessionId: `family-${ADMIN_USER_ID}`,
      });

      expect(exceptionsOf(revokedDevice)).toEqual([
        {
          status: 'error',
          code: 'SESSION_REVOKED',
          message: 'This device was signed out',
        },
      ]);
      expect(revokedDevice.disconnect).toHaveBeenCalledWith(true);
      expect(preClaimDevice.emit).not.toHaveBeenCalled();
      expect(preClaimDevice.disconnect).toHaveBeenCalledWith(true);
      expect(otherDevice.disconnect).not.toHaveBeenCalled();
      expect(otherMember.disconnect).not.toHaveBeenCalled();
    });

    it("drops every one of the member's sockets with no frame when no device is named", async () => {
      const first = await connect(harness, 'socket-first');
      const second = await connect(harness, 'socket-second');
      const otherMember = await connect(
        harness,
        'socket-operator',
        OPERATOR_USER_ID,
      );

      harness.gateway.handleSessionRevoked({ userId: ADMIN_USER_ID });

      expect(first.emit).not.toHaveBeenCalled();
      expect(first.disconnect).toHaveBeenCalledWith(true);
      expect(second.disconnect).toHaveBeenCalledWith(true);
      expect(otherMember.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('lockdown', () => {
    it('drops only the grant sockets with PLATFORM_LOCKED and the message', async () => {
      const admin = await connect(harness, 'socket-admin');
      const operator = await connectOperator(harness);
      harness.lockdown.lockdownMessage = 'Back soon';
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');

      await harness.gateway.handleLockdownEnabled();

      expect(exceptionsOf(operator)).toEqual([
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ]);
      expect(operator.disconnect).toHaveBeenCalledWith(true);
      expect(admin.disconnect).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        'Lockdown enabled: disconnecting 1 VJ operator sockets',
      );
    });

    it('uses the default message when the settings read fails', async () => {
      const operator = await connectOperator(harness);
      harness.platformSettings.get.mockRejectedValueOnce(new Error('db down'));

      await harness.gateway.handleLockdownEnabled();

      expect(exceptionsOf(operator)).toEqual([
        {
          status: 'error',
          code: 'PLATFORM_LOCKED',
          message: DEFAULT_LOCKDOWN_MESSAGE,
        },
      ]);
    });

    it('reads nothing and logs nothing when no grant socket is connected', async () => {
      await connect(harness, 'socket-admin');
      harness.platformSettings.get.mockClear();
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');

      await harness.gateway.handleLockdownEnabled();

      expect(harness.platformSettings.get).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('disconnect and sweep', () => {
    it('clears the expiry timer, so a gone socket gets no TOKEN_EXPIRED', async () => {
      harness.claimsOverride.set(ADMIN_USER_ID, { exp: nowInSeconds() + 60 });
      const client = await connect(harness, 'socket-admin');

      harness.gateway.handleDisconnect(asClient(client));
      jest.advanceTimersByTime(120_000);

      expect(client.emit).not.toHaveBeenCalled();
    });

    it('clears every per-socket bucket by socket id and no member bucket', async () => {
      const clearSpy = jest.spyOn(TokenBucketLimiter.prototype, 'clear');
      const client = await connect(harness, 'socket-admin');

      harness.gateway.handleDisconnect(asClient(client));

      expect(clearSpy).toHaveBeenCalledTimes(PER_SOCKET_LIMITER_COUNT);
      for (const call of clearSpy.mock.calls) {
        expect(call).toEqual(['socket-admin']);
      }
    });

    it('starts a fresh clock:sync bucket for a socket id seen again', async () => {
      const client = await connect(harness, 'socket-admin');
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        await harness.gateway.handleClockSync(asClient(client), {});
      }
      const refused = await harness.gateway.handleClockSync(
        asClient(client),
        {},
      );
      expect(refused).toEqual(
        expect.objectContaining({ ok: false, code: 'vj_rate_limited' }),
      );

      harness.gateway.handleDisconnect(asClient(client));
      client.disconnect(true);
      const again = await connect(harness, 'socket-admin');
      const ack = await harness.gateway.handleClockSync(asClient(again), {});

      expect(ack).toEqual({ ok: true, serverNow: START });
    });

    it('sweeps every bucket on the sweep interval, then the stages', async () => {
      harness.gateway.onModuleInit();
      const sweepSpy = jest.spyOn(TokenBucketLimiter.prototype, 'sweepIdle');
      const stageSweepSpy = jest.spyOn(harness.stages, 'sweep');

      jest.advanceTimersByTime(SWEEP_INTERVAL_MS - 1);
      expect(sweepSpy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(sweepSpy).toHaveBeenCalledTimes(LIMITER_COUNT);
      for (const call of sweepSpy.mock.calls) {
        expect(call).toEqual([START + SWEEP_INTERVAL_MS]);
      }
      expect(stageSweepSpy).toHaveBeenCalledWith(START + SWEEP_INTERVAL_MS);
      const lastLimiterSweep = Math.max(...sweepSpy.mock.invocationCallOrder);
      expect(stageSweepSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
        lastLimiterSweep,
      );
    });

    it('stops the sweep on module destroy', () => {
      harness.gateway.onModuleInit();
      harness.gateway.onModuleDestroy();
      const sweepSpy = jest.spyOn(TokenBucketLimiter.prototype, 'sweepIdle');

      jest.advanceTimersByTime(SWEEP_INTERVAL_MS * 2);

      expect(sweepSpy).not.toHaveBeenCalled();
    });
  });
});
