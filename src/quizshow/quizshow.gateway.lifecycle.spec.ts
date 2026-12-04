/**
 * Pins the `/quizshow` (Pulse Live) socket lifecycle through the gateway's
 * own handlers: the member and paired-screen handshake verdicts, the
 * lockout, the chained expiry timer, `session:reauth` for members, hosts,
 * screens, players and helper remotes, the session-revoked and lockdown
 * drops, the limiter sweep and the disconnect cleanup. Written before the
 * lifecycle moved into `src/realtime-gateway/`, so it holds the behaviour
 * both before and after that move. A fake namespace and fake timers drive it.
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Namespace } from 'socket.io';
import type { Repository } from 'typeorm';
import type { RefreshToken } from '../auth/entities/refresh-token.entity';
import { socketTicketService } from '../auth/socket-ticket.service';
import { TokenBucketLimiter } from '../chat/ws-rate-limiter';
import { DEFAULT_LOCKDOWN_MESSAGE } from '../common/lockdown.constants';
import type { FeatureAccessService } from '../early-access/feature-access.service';
import type { Event } from '../events/entities/event.entity';
import { EventStatus } from '../events/entities/event.entity';
import type { EventBan } from '../events/entities/event-ban.entity';
import type { EventsService } from '../events/events.service';
import * as launchedFeatures from '../launchedFeatures';
import type { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import type { BlockFilterService } from '../social/block-filter.service';
import type { Profile } from '../users/entities/profile.entity';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import type { QuizshowPlayerRecord } from './entities/quizshow-player.entity';
import type { QuizshowQuizRecord } from './entities/quizshow-quiz.entity';
import type { QuizshowSessionRecord } from './entities/quizshow-session.entity';
import { QuizshowAccessService } from './quizshow-access.service';
import { QuizshowDevicePairingService } from './quizshow-device-pairing.service';
import {
  QUIZSHOW_LIMITS,
  QUIZSHOW_WHEEL_SETTINGS_DEFAULTS,
  type QuizshowAttachRole,
} from './quizshow.contract';
import { createLobbyState } from './quizshow-engine-state';
import type { QuizshowLiveState } from './quizshow-engine-types';
import { QuizshowGateway } from './quizshow.gateway';
import type { QuizshowPersistenceService } from './quizshow-persistence.service';
import type { QuizshowSessionsService } from './quizshow-sessions.service';
import { QuizshowRuntimeService } from './quizshow-runtime.service';
import type { QuizshowRandom } from './quizshow-snapshot';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const EVENT_ID = 'event-1';
const HOST_USER_ID = 'host-user';
const PLAYER_USER_ID = 'player-user';
const OUTSIDER_USER_ID = 'outsider-user';
const ADMIN_USER_ID = 'admin-user';
const MODERATOR_USER_ID = 'moderator-user';
const SCREEN_PAIRING_ID = 'pairing-screen-1';
const OTHER_SCREEN_PAIRING_ID = 'pairing-screen-2';
const START = Date.UTC(2026, 11, 4, 22, 0, 0);
const OPEN_STATUSES = new Set(['lobby', 'running', 'paused']);
/** `setTimeout` clamps a longer delay, so the expiry chains legs of this length. */
const LONGEST_TIMER_LEG_MS = 2_147_483_647;
/** Handshake, reauth, attach, player settings, submission, host, time ping and reaction. */
const LIMITER_COUNT = 8;
const SWEEP_INTERVAL_MS = 60_000;
const TOKEN_EXPIRED_FRAME = {
  status: 'error',
  code: 'TOKEN_EXPIRED',
  message: 'Token expired',
};

type GatewayClient = Parameters<QuizshowGateway['handleConnection']>[0];

interface FakeHandshakeAuth {
  token?: string;
  deviceTicket?: string;
}

interface FakeClient {
  id: string;
  connected: boolean;
  handshake: {
    auth: FakeHandshakeAuth;
    headers: Record<string, string | undefined>;
  };
  data: Record<string, unknown>;
  emit: jest.Mock;
  join: jest.Mock;
  leave: jest.Mock;
  disconnect: jest.Mock;
  /** The rooms `join` and `leave` kept, as `socket.rooms`. */
  rooms: Set<string>;
  /** `client.timeout(ms)`: returns an emitter that records each `time:probe`. */
  timeout: jest.Mock;
  probes: string[];
}

interface LockdownSettings {
  lockdownEnabled: boolean;
  lockdownAllowsModerators: boolean;
  lockdownMessage: string | null;
}

interface Harness {
  gateway: QuizshowGateway;
  runtime: QuizshowRuntimeService;
  sockets: Map<string, FakeClient>;
  disconnectSockets: jest.Mock;
  roleByUserId: Map<string, UserRole>;
  statusByUserId: Map<string, UserStatus>;
  lockdown: LockdownSettings;
  platformSettings: { get: jest.Mock };
  users: { findOne: jest.Mock };
  refreshTokens: { exists: jest.Mock };
  jwt: { verifyAsync: jest.Mock };
  claimsOverride: Map<string, Record<string, unknown>>;
  /** Members without a Pulse Live grant; everyone else holds one. */
  ungrantedUserIds: Set<string>;
  featureAccess: { canUseFeature: jest.Mock };
  /** The real pairing service, so tickets are minted and verified as in production. */
  pairingService: QuizshowDevicePairingService;
}

function deterministicRandom(): QuizshowRandom {
  let counter = 0;
  return {
    uuid: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
    integerBelow: () => 0,
  };
}

const NO_TEXT = { en: '', pt: '' };

function lobbyState(): QuizshowLiveState {
  return createLobbyState({
    sessionId: SESSION_ID,
    eventId: EVENT_ID,
    eventSlug: 'pride-night',
    eventTitle: 'Pride night',
    kind: 'event',
    gameId: null,
    hostUserId: HOST_USER_ID,
    openedByUserId: HOST_USER_ID,
    isAdultsOnly: false,
    joinCode: 'ABC234',
    playMode: 'solo',
    maxTeamSize: null,
    isReviewOn: false,
    isPractice: false,
    snapshot: {
      title: 'Pride night quiz',
      languages: 'both',
      screenLanguage: 'en',
      sourceUpdatedAt: '2026-12-04T21:00:00.000Z',
      rounds: [
        {
          id: 'round-1',
          kind: 'quiz',
          title: { en: 'Round', pt: 'Ronda' },
          contentLabel: 'none',
          settings: {
            timeLimitSeconds: 20,
            isSpeedBonusOn: true,
            isJokerAllowed: true,
            writeSeconds: 60,
            voteSeconds: 30,
            isWarmUp: false,
            talkSeconds: 0 as const,
            ...QUIZSHOW_WHEEL_SETTINGS_DEFAULTS,
          },
          questions: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              type: 'true_false',
              prompt: { en: 'Is it true?', pt: 'É verdade?' },
              mediaRef: null,
              mediaUrl: null,
              mediaAlt: NO_TEXT,
              mediaReveal: 'instant',
              revealNote: NO_TEXT,
              numberUnit: NO_TEXT,
              timeLimitSeconds: null,
              points: 1000,
              options: [],
              answer: { isTrue: true },
              acceptedAnswers: [],
              shownOptions: null,
            },
          ],
        },
      ],
    },
    attachedOrganiserUserIds: new Set<string>(),
    nextEvent: null,
    startedAt: START,
  });
}

function createHarness(): Harness {
  const state = lobbyState();
  const persistence = {
    loadLiveState: jest.fn((sessionId: string) =>
      Promise.resolve(
        sessionId === SESSION_ID && OPEN_STATUSES.has(state.status)
          ? state
          : null,
      ),
    ),
    enqueue: jest.fn(),
    enqueueBatch: jest.fn(),
    flush: jest.fn(() => Promise.resolve()),
    flushAll: jest.fn(() => Promise.resolve()),
    isOpenSessionIdle: jest.fn(() => Promise.resolve(false)),
  };
  const runtime = new QuizshowRuntimeService(
    persistence as unknown as QuizshowPersistenceService,
    deterministicRandom(),
  );
  const sockets = new Map<string, FakeClient>();
  const disconnectSockets = jest.fn();
  const namespace = {
    sockets,
    adapter: {
      get rooms(): Map<string, Set<string>> {
        const socketIdsByRoom = new Map<string, Set<string>>();
        for (const [socketId, client] of sockets) {
          for (const room of client.rooms) {
            const socketIds = socketIdsByRoom.get(room) ?? new Set<string>();
            socketIds.add(socketId);
            socketIdsByRoom.set(room, socketIds);
          }
        }
        return socketIdsByRoom;
      },
    },
    to: () => ({ emit: () => true }),
    in: () => ({ socketsLeave: () => undefined }),
    disconnectSockets,
  } as unknown as Namespace;

  const organiserUserIds = new Set<string>([HOST_USER_ID]);
  const eventsService = {
    isOrganizer: jest.fn((_eventId: string, userId: string) =>
      Promise.resolve(organiserUserIds.has(userId)),
    ),
    assertCanView: jest.fn((_event: Event, userId: string) =>
      Promise.resolve(organiserUserIds.has(userId)),
    ),
  };
  const event = {
    id: EVENT_ID,
    hostId: HOST_USER_ID,
    slug: 'pride-night',
    status: EventStatus.Published,
    formatDetails: null,
  } as unknown as Event;
  const events = { findOne: jest.fn(() => Promise.resolve(event)) };
  const roleByUserId = new Map<string, UserRole>([
    [ADMIN_USER_ID, UserRole.Admin],
    [MODERATOR_USER_ID, UserRole.Moderator],
  ]);
  const statusByUserId = new Map<string, UserStatus>();
  const users = {
    findOne: jest.fn((options: { where: { id: string } }) =>
      Promise.resolve({
        id: options.where.id,
        role: roleByUserId.get(options.where.id) ?? UserRole.Member,
        status: statusByUserId.get(options.where.id) ?? UserStatus.Active,
        restricted: false,
        restrictedUntil: null,
      }),
    ),
  };
  const profiles = {
    findOne: jest.fn(() =>
      Promise.resolve({
        userId: PLAYER_USER_ID,
        firstName: 'Robin',
        avatarUrl: null,
        photoVisible: false,
      }),
    ),
  };
  const refreshTokens = { exists: jest.fn(() => Promise.resolve(true)) };
  const sessionRows = { findOne: jest.fn(() => Promise.resolve(null)) };
  const lockdown: LockdownSettings = {
    lockdownEnabled: false,
    lockdownAllowsModerators: false,
    lockdownMessage: null,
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
  const ungrantedUserIds = new Set<string>();
  const featureAccess = {
    canUseFeature: jest.fn((_featureKey: string, userId: string | null) =>
      Promise.resolve(userId !== null && !ungrantedUserIds.has(userId)),
    ),
  };
  const blockFilter = {
    isBlockedEitherWay: jest.fn(() => Promise.resolve(false)),
  };
  const access = new QuizshowAccessService(
    events as unknown as Repository<Event>,
    {
      exists: jest.fn(() => Promise.resolve(false)),
    } as unknown as Repository<EventBan>,
    users as unknown as Repository<User>,
    {
      find: jest.fn(() => Promise.resolve([])),
    } as unknown as Repository<QuizshowSessionRecord>,
    {
      findOne: jest.fn(() => Promise.resolve(null)),
      count: jest.fn(() => Promise.resolve(0)),
      exists: jest.fn(() => Promise.resolve(false)),
    } as unknown as Repository<QuizshowPlayerRecord>,
    eventsService as unknown as EventsService,
    blockFilter as unknown as BlockFilterService,
    {
      findOne: jest.fn(() => Promise.resolve(null)),
    } as unknown as Repository<QuizshowQuizRecord>,
    {
      findOne: jest.fn(() => Promise.resolve(null)),
    } as unknown as Repository<Profile>,
  );
  const sessionsService = {
    notifyGuestsForSession: jest.fn(
      (_sessionId: string): Promise<string | null> => Promise.resolve(null),
    ),
  };
  const pairingService = new QuizshowDevicePairingService(new JwtService({}), {
    getOrThrow: () => 'secret',
  } as unknown as ConfigService);
  const gateway = new QuizshowGateway(
    jwt as unknown as JwtService,
    { getOrThrow: () => 'secret' } as unknown as ConfigService,
    runtime,
    access,
    eventsService as unknown as EventsService,
    users as unknown as Repository<User>,
    profiles as unknown as Repository<Profile>,
    refreshTokens as unknown as Repository<RefreshToken>,
    sessionRows as unknown as Repository<QuizshowSessionRecord>,
    platformSettings as unknown as PlatformSettingsService,
    featureAccess as unknown as FeatureAccessService,
    sessionsService as unknown as QuizshowSessionsService,
    pairingService,
    blockFilter as unknown as BlockFilterService,
  );
  gateway.namespace = namespace;
  gateway.afterInit(namespace);
  return {
    gateway,
    runtime,
    sockets,
    disconnectSockets,
    roleByUserId,
    statusByUserId,
    lockdown,
    platformSettings,
    users,
    refreshTokens,
    jwt,
    claimsOverride,
    ungrantedUserIds,
    featureAccess,
    pairingService,
  };
}

function makeClient(
  harness: Harness,
  socketId: string,
  auth: FakeHandshakeAuth,
): FakeClient {
  const client: FakeClient = {
    id: socketId,
    connected: true,
    handshake: { auth, headers: {} },
    data: {},
    emit: jest.fn(),
    join: jest.fn((room: string) => {
      client.rooms.add(room);
      return Promise.resolve();
    }),
    leave: jest.fn((room: string) => {
      client.rooms.delete(room);
      return Promise.resolve();
    }),
    disconnect: jest.fn(),
    rooms: new Set<string>(),
    timeout: jest.fn(() => ({
      emit: (event: string) => {
        client.probes.push(event);
        return true;
      },
    })),
    probes: [],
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
  token: string | null = PLAYER_USER_ID,
): Promise<FakeClient> {
  const client = makeClient(harness, socketId, token === null ? {} : { token });
  await harness.gateway.handleConnection(asClient(client));
  return client;
}

/** A TV socket: a device ticket in the handshake and no member token. */
async function connectScreen(
  harness: Harness,
  socketId: string,
  deviceTicket: string,
): Promise<FakeClient> {
  const client = makeClient(harness, socketId, { deviceTicket });
  await harness.gateway.handleConnection(asClient(client));
  return client;
}

function mintScreenTicket(
  harness: Harness,
  pairingId: string = SCREEN_PAIRING_ID,
  issuedAt?: number,
): string {
  return harness.pairingService.mintDeviceTicket({
    sessionId: SESSION_ID,
    pairingId,
    kind: 'screen',
    helperUserId: null,
    now: issuedAt,
  });
}

function attach(
  harness: Harness,
  client: FakeClient,
  role: QuizshowAttachRole,
  deviceTicket?: string,
) {
  return harness.gateway.handleAttach(asClient(client), {
    sessionId: SESSION_ID,
    as: role,
    ...(deviceTicket === undefined ? {} : { deviceTicket }),
  });
}

async function attachedAs(
  harness: Harness,
  socketId: string,
  userId: string,
  role: QuizshowAttachRole,
): Promise<FakeClient> {
  const client = await connect(harness, socketId, userId);
  expect(await attach(harness, client, role)).toMatchObject({ ok: true });
  return client;
}

/** The device starts a code, the host pairs it, and the pairing is live in the session. */
async function pairHelperThroughHost(
  harness: Harness,
  hostRemote: FakeClient,
): Promise<string> {
  const start = harness.pairingService.startPairing('helper', OUTSIDER_USER_ID);
  const ack = await harness.gateway.handleHostPairDevice(asClient(hostRemote), {
    pairingCode: start.pairingCode,
  });
  if (!ack.ok) throw new Error(`host:pairDevice refused with ${ack.code}`);
  return start.pairingId;
}

/**
 * A member socket attached as a helper remote with a ticket issued at
 * `ticketIssuedAt`; resolves the socket and the ticket's exp in seconds.
 */
async function attachedHelper(
  harness: Harness,
  ticketIssuedAt: number = Date.now(),
): Promise<{ client: FakeClient; ticketExp: number }> {
  const hostRemote = await attachedAs(
    harness,
    'socket-host',
    HOST_USER_ID,
    'host',
  );
  const pairingId = await pairHelperThroughHost(harness, hostRemote);
  const helperTicket = harness.pairingService.mintDeviceTicket({
    sessionId: SESSION_ID,
    pairingId,
    kind: 'helper',
    helperUserId: OUTSIDER_USER_ID,
    now: ticketIssuedAt,
  });
  const ticketExp =
    harness.pairingService.verifyDeviceTicket(helperTicket)?.exp ?? 0;
  const client = await connect(harness, 'socket-helper', OUTSIDER_USER_ID);
  expect(await attach(harness, client, 'host', helperTicket)).toMatchObject({
    ok: true,
  });
  return { client, ticketExp };
}

function exceptionsOf(client: FakeClient): unknown[] {
  return client.emit.mock.calls
    .filter((call: unknown[]) => call[0] === 'exception')
    .map((call: unknown[]) => call[1]);
}

function pongsOf(client: FakeClient): unknown[] {
  return client.emit.mock.calls.filter(
    (call: unknown[]) => call[0] === 'time:pong',
  );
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

function nowInSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe('QuizshowGateway lifecycle', () => {
  let harness: Harness;

  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    });
    jest.setSystemTime(START);
    jest.spyOn(launchedFeatures, 'isFeatureLaunched').mockReturnValue(true);
    harness = createHarness();
  });

  afterEach(() => {
    harness.runtime.onModuleDestroy();
    harness.gateway.onModuleDestroy();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('handshake', () => {
    it('stores the admission promise before the first await', () => {
      const client = makeClient(harness, 'socket-early', {
        token: PLAYER_USER_ID,
      });

      const connecting = harness.gateway.handleConnection(asClient(client));

      expect(client.data.admission).toBeInstanceOf(Promise);
      return connecting;
    });

    it('refuses with NOT_FOUND before any token check while the feature is closed', async () => {
      jest.spyOn(launchedFeatures, 'isFeatureLaunched').mockReturnValue(false);
      jest
        .spyOn(launchedFeatures, 'isEarlyAccessFeature')
        .mockReturnValue(false);

      const client = await connect(harness, 'socket-closed');

      expect(await client.data.admission).toBeNull();
      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'NOT_FOUND',
          message: 'This feature is not available yet.',
        },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(client.data.userId).toBeUndefined();
      expect(harness.jwt.verifyAsync).not.toHaveBeenCalled();
    });

    it('admits a member and records the user and credential fields', async () => {
      const client = await connect(harness, 'socket-player');

      expect(await client.data.admission).toBe(PLAYER_USER_ID);
      expect(client.data.userId).toBe(PLAYER_USER_ID);
      expect(client.data.exp).toBe(nowInSeconds() + 900);
      expect(client.data.familyId).toBe(`family-${PLAYER_USER_ID}`);
      expect(client.data.expiryTimer).toBeDefined();
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('admits a token minted before the sid claim without a family read', async () => {
      harness.claimsOverride.set(PLAYER_USER_ID, { sid: undefined });

      const client = await connect(harness, 'socket-pre-claim');

      expect(client.data.userId).toBe(PLAYER_USER_ID);
      expect(client.data.familyId).toBeUndefined();
      expect(harness.refreshTokens.exists).not.toHaveBeenCalled();
    });

    const handshakeRefusals: Array<
      [string, string | null, (current: Harness) => void, string]
    > = [
      ['a missing token', null, () => undefined, 'UNAUTHORIZED'],
      [
        'a token whose signature fails',
        PLAYER_USER_ID,
        (current) => {
          current.jwt.verifyAsync.mockRejectedValueOnce(new Error('bad'));
        },
        'UNAUTHORIZED',
      ],
      [
        'an inactive claim',
        PLAYER_USER_ID,
        (current) => {
          current.claimsOverride.set(PLAYER_USER_ID, {
            status: UserStatus.Suspended,
          });
        },
        'SESSION_REVOKED',
      ],
      [
        'a missing row',
        PLAYER_USER_ID,
        (current) => {
          current.users.findOne.mockResolvedValueOnce(null);
        },
        'UNAUTHORIZED',
      ],
      [
        'an inactive row',
        PLAYER_USER_ID,
        (current) => {
          current.statusByUserId.set(PLAYER_USER_ID, UserStatus.Suspended);
        },
        'SESSION_REVOKED',
      ],
      [
        'a signed-out family',
        PLAYER_USER_ID,
        (current) => {
          current.refreshTokens.exists.mockResolvedValueOnce(false);
        },
        'SESSION_REVOKED',
      ],
      [
        'a sid that is not a string',
        PLAYER_USER_ID,
        (current) => {
          current.claimsOverride.set(PLAYER_USER_ID, { sid: 42 });
        },
        'UNAUTHORIZED',
      ],
    ];

    it.each(handshakeRefusals)(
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
          `Pulse Live handshake refused: ${expectedCode}`,
        );
      },
    );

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
        'Pulse Live handshake failed: SERVER_ERROR',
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
      const otherMember = await connect(harness, 'socket-host', HOST_USER_ID);
      expect(otherMember.disconnect).not.toHaveBeenCalled();
    });

    it('sets nothing on a socket that left while the checks awaited', async () => {
      const client = makeClient(harness, 'socket-gone', {
        token: PLAYER_USER_ID,
      });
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
      harness.claimsOverride.set(PLAYER_USER_ID, { exp: nowInSeconds() });

      const client = await connect(harness, 'socket-stale');

      expect(await client.data.admission).toBeNull();
      expect(client.data.userId).toBeUndefined();
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('lockout at the handshake', () => {
    it('refuses a member with PLATFORM_LOCKED and the lockdown message', async () => {
      harness.lockdown.lockdownEnabled = true;
      harness.lockdown.lockdownMessage = 'Back soon';

      const client = await connect(harness, 'socket-player');

      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(await client.data.admission).toBeNull();
    });

    it.each([
      ['null', null],
      ['empty', ''],
    ])(
      'uses the default lockdown message when the message is %s',
      async (_label, lockdownMessage) => {
        harness.lockdown.lockdownEnabled = true;
        harness.lockdown.lockdownMessage = lockdownMessage;

        const client = await connect(harness, 'socket-player');

        expect(exceptionsOf(client)).toEqual([
          {
            status: 'error',
            code: 'PLATFORM_LOCKED',
            message: DEFAULT_LOCKDOWN_MESSAGE,
          },
        ]);
      },
    );

    it('admits an Admin during a lockdown after reading the settings', async () => {
      harness.lockdown.lockdownEnabled = true;

      const client = await connect(harness, 'socket-admin', ADMIN_USER_ID);

      expect(client.data.userId).toBe(ADMIN_USER_ID);
      expect(harness.platformSettings.get).toHaveBeenCalled();
    });

    it('admits a moderator when the lockdown allows moderators', async () => {
      harness.lockdown.lockdownEnabled = true;
      harness.lockdown.lockdownAllowsModerators = true;

      const client = await connect(
        harness,
        'socket-moderator',
        MODERATOR_USER_ID,
      );

      expect(client.data.userId).toBe(MODERATOR_USER_ID);
    });

    it('refuses an Admin with SERVER_ERROR when the settings read fails', async () => {
      harness.platformSettings.get.mockRejectedValueOnce(new Error('db down'));

      const client = await connect(harness, 'socket-admin', ADMIN_USER_ID);

      expect(exceptionsOf(client)).toEqual([
        {
          status: 'error',
          code: 'SERVER_ERROR',
          message: 'Internal server error',
        },
      ]);
      expect(client.data.userId).toBeUndefined();
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('paired screen handshake', () => {
    it('admits a screen ticket with no explicit token as a device and arms the drop at the ticket exp', async () => {
      const deviceTicket = mintScreenTicket(harness);
      const ticketExp =
        harness.pairingService.verifyDeviceTicket(deviceTicket)?.exp;

      const client = await connectScreen(harness, 'socket-tv', deviceTicket);

      expect(await client.data.admission).toBeNull();
      expect(client.data.userId).toBeUndefined();
      expect(client.data.device).toEqual({
        pairingId: SCREEN_PAIRING_ID,
        sessionId: SESSION_ID,
        kind: 'screen',
      });
      expect(client.data.exp).toBe(ticketExp);
      expect(client.data.expiryTimer).toBeDefined();
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(harness.jwt.verifyAsync).not.toHaveBeenCalled();
    });

    it('takes the member path for a device ticket beside an explicit token', async () => {
      const client = makeClient(harness, 'socket-token', {
        token: PLAYER_USER_ID,
        deviceTicket: mintScreenTicket(harness),
      });

      await harness.gateway.handleConnection(asClient(client));

      expect(await client.data.admission).toBe(PLAYER_USER_ID);
      expect(client.data.userId).toBe(PLAYER_USER_ID);
      expect(client.data.device).toBeUndefined();
    });

    it('refuses a helper ticket alone with UNAUTHORIZED', async () => {
      const helperTicket = harness.pairingService.mintDeviceTicket({
        sessionId: SESSION_ID,
        pairingId: 'pairing-helper-1',
        kind: 'helper',
        helperUserId: OUTSIDER_USER_ID,
      });
      const debugSpy = jest.spyOn(Logger.prototype, 'debug');

      const client = await connectScreen(harness, 'socket-phone', helperTicket);

      expect(exceptionsOf(client)).toEqual([
        expect.objectContaining({ status: 'error', code: 'UNAUTHORIZED' }),
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(client.data.device).toBeUndefined();
      expect(debugSpy).toHaveBeenCalledWith(
        'Pulse Live handshake refused: UNAUTHORIZED',
      );
    });

    it('meters the device handshake per pairing', async () => {
      const deviceTicket = mintScreenTicket(harness);
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const client = await connectScreen(
          harness,
          `socket-tv-${attempt}`,
          deviceTicket,
        );
        expect(client.data.device).toBeDefined();
        harness.gateway.handleDisconnect(asClient(client));
        client.disconnect(true);
      }

      const eleventh = await connectScreen(
        harness,
        'socket-tv-11',
        deviceTicket,
      );
      const otherScreen = await connectScreen(
        harness,
        'socket-tv-other',
        mintScreenTicket(harness, OTHER_SCREEN_PAIRING_ID),
      );

      expect(exceptionsOf(eleventh)).toEqual([
        {
          status: 'error',
          code: 'RATE_LIMITED',
          message: 'You are reconnecting too quickly',
        },
      ]);
      expect(eleventh.data.device).toBeUndefined();
      expect(otherScreen.data.device).toBeDefined();
    });

    it('refuses a screen during a lockdown with PLATFORM_LOCKED under the member rule', async () => {
      harness.lockdown.lockdownEnabled = true;
      harness.lockdown.lockdownAllowsModerators = true;
      harness.lockdown.lockdownMessage = 'Back soon';

      const client = await connectScreen(
        harness,
        'socket-tv',
        mintScreenTicket(harness),
      );

      expect(exceptionsOf(client)).toEqual([
        { status: 'error', code: 'PLATFORM_LOCKED', message: 'Back soon' },
      ]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(client.data.device).toBeUndefined();
    });

    it('drops a screen at its ticket exp with TOKEN_EXPIRED', async () => {
      const shortTicket = mintScreenTicket(
        harness,
        SCREEN_PAIRING_ID,
        Date.now() - QUIZSHOW_LIMITS.deviceTicketTtlMs + 60_000,
      );
      const client = await connectScreen(harness, 'socket-tv', shortTicket);

      jest.advanceTimersByTime(59_999);
      expect(client.disconnect).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('expiry', () => {
    it('drops the socket at exp with TOKEN_EXPIRED', async () => {
      harness.claimsOverride.set(PLAYER_USER_ID, { exp: nowInSeconds() + 60 });
      const client = await connect(harness, 'socket-expiring');

      jest.advanceTimersByTime(59_999);
      expect(client.disconnect).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('chains timer legs for an exp past the longest setTimeout delay', async () => {
      const fortyDaysInSeconds = 40 * 24 * 60 * 60;
      harness.claimsOverride.set(PLAYER_USER_ID, {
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
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
    });
  });

  describe('session:reauth', () => {
    it('acks quizshow_wrong_role to a paired screen socket and keeps it', async () => {
      const client = await connectScreen(
        harness,
        'socket-tv',
        mintScreenTicket(harness),
      );

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(PLAYER_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'quizshow_wrong_role',
        message: 'This action belongs to another role of the live game.',
        serverNow: Date.now(),
      });
      expect(client.disconnect).not.toHaveBeenCalled();
      expect(client.emit).not.toHaveBeenCalled();
    });

    it('acks UNAUTHORIZED for a refused handshake', async () => {
      const client = await connect(harness, 'socket-refused', null);

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(PLAYER_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'UNAUTHORIZED',
        serverNow: Date.now(),
      });
    });

    it('meters reauth per member and refuses the 11th without a drop', async () => {
      const client = await connect(harness, 'socket-player');
      const otherClient = await connect(harness, 'socket-player-2');
      for (let attempt = 1; attempt <= 10; attempt += 1) {
        const target = attempt % 2 === 0 ? client : otherClient;
        const ack = await harness.gateway.handleReauth(asClient(target), {
          ticket: mintTicket(PLAYER_USER_ID),
        });
        expect(ack.ok).toBe(true);
      }

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(PLAYER_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'RATE_LIMITED',
        serverNow: Date.now(),
      });
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    const reauthRefusals: Array<
      [string, (current: Harness) => string, string]
    > = [
      ['a ticket nobody minted', () => 'qp_st_unknown', 'UNAUTHORIZED'],
      [
        "another member's ticket",
        () => mintTicket(HOST_USER_ID),
        'UNAUTHORIZED',
      ],
      [
        'a ticket minted while suspended',
        () => mintTicket(PLAYER_USER_ID, { status: UserStatus.Suspended }),
        'SESSION_REVOKED',
      ],
      [
        'a signed-out family',
        (current) => {
          current.refreshTokens.exists.mockResolvedValueOnce(false);
          return mintTicket(PLAYER_USER_ID);
        },
        'SESSION_REVOKED',
      ],
      [
        'a lockdown',
        (current) => {
          current.lockdown.lockdownEnabled = true;
          current.lockdown.lockdownMessage = 'Back soon';
          return mintTicket(PLAYER_USER_ID);
        },
        'PLATFORM_LOCKED',
      ],
      [
        'an infrastructure failure',
        (current) => {
          current.users.findOne.mockRejectedValueOnce(new Error('db down'));
          return mintTicket(PLAYER_USER_ID);
        },
        'SERVER_ERROR',
      ],
    ];

    it.each(reauthRefusals)(
      'refuses %s and drops with TOKEN_EXPIRED alone',
      async (_label, ticketOf, expectedCode) => {
        const client = await connect(harness, 'socket-player');
        const ticket = ticketOf(harness);
        const debugSpy = jest.spyOn(Logger.prototype, 'debug');

        const ack = await harness.gateway.handleReauth(asClient(client), {
          ticket,
        });

        expect(ack).toEqual({
          ok: false,
          code: expectedCode,
          serverNow: Date.now(),
        });
        expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
        expect(client.disconnect).toHaveBeenCalledWith(true);
        expect(debugSpy).toHaveBeenCalledWith(
          `Pulse Live session:reauth refused: ${expectedCode}`,
        );
      },
    );

    it.each<QuizshowAttachRole>(['host', 'screen'])(
      'refuses a %s socket whose grant is gone with NOT_FOUND and drops it',
      async (role) => {
        const client = await attachedAs(
          harness,
          `socket-${role}`,
          HOST_USER_ID,
          role,
        );
        harness.ungrantedUserIds.add(HOST_USER_ID);

        const ack = await harness.gateway.handleReauth(asClient(client), {
          ticket: mintTicket(HOST_USER_ID),
        });

        expect(ack).toEqual({
          ok: false,
          code: 'NOT_FOUND',
          serverNow: Date.now(),
        });
        expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
        expect(client.disconnect).toHaveBeenCalledWith(true);
      },
    );

    it("reads no grant on a player socket's reauth", async () => {
      const client = await attachedAs(
        harness,
        'socket-player',
        PLAYER_USER_ID,
        'player',
      );
      harness.ungrantedUserIds.add(PLAYER_USER_ID);
      harness.featureAccess.canUseFeature.mockClear();

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(PLAYER_USER_ID),
      });

      expect(ack.ok).toBe(true);
      expect(harness.featureAccess.canUseFeature).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it("reads no grant on a helper socket's reauth", async () => {
      const { client } = await attachedHelper(harness);
      harness.ungrantedUserIds.add(OUTSIDER_USER_ID);
      harness.featureAccess.canUseFeature.mockClear();

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(OUTSIDER_USER_ID),
      });

      expect(ack.ok).toBe(true);
      expect(harness.featureAccess.canUseFeature).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('renews exp and familyId and moves the drop', async () => {
      harness.claimsOverride.set(PLAYER_USER_ID, { exp: nowInSeconds() + 60 });
      const client = await connect(harness, 'socket-player');
      jest.advanceTimersByTime(10_000);
      const ticket = mintTicket(PLAYER_USER_ID, {
        familyId: 'family-renewed',
        ttlMs: 15 * 60_000,
      });

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket,
      });

      const renewedExp = Math.floor((START + 10_000 + 15 * 60_000) / 1000);
      expect(ack).toEqual({ ok: true, exp: renewedExp, serverNow: Date.now() });
      expect(client.data.exp).toBe(renewedExp);
      expect(client.data.familyId).toBe('family-renewed');
      jest.advanceTimersByTime(60_000);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(renewedExp * 1000 - Date.now());
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('refuses a helper whose ticket exp passed with quizshow_device_ticket_expired before redeeming', async () => {
      const { client } = await attachedHelper(harness);
      // Stands for the clock passing the ticket's exp; the drop timer would fire first.
      client.data.helperTicketExp = nowInSeconds() - 1;
      const ticket = mintTicket(OUTSIDER_USER_ID);
      harness.users.findOne.mockClear();

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket,
      });

      expect(ack).toEqual({
        ok: false,
        code: 'quizshow_device_ticket_expired',
        message: 'This pairing expired. Pair the screen again.',
        serverNow: Date.now(),
      });
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
      expect(harness.users.findOne).not.toHaveBeenCalled();
      expect(
        socketTicketService.redeem(ticket, OUTSIDER_USER_ID),
      ).not.toBeNull();
    });

    it("acks a helper the ticket exp when it comes before the credential's and drops there", async () => {
      const { client, ticketExp } = await attachedHelper(
        harness,
        Date.now() - QUIZSHOW_LIMITS.deviceTicketTtlMs + 60_000,
      );

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(OUTSIDER_USER_ID, { ttlMs: 15 * 60_000 }),
      });

      expect(ack).toEqual({ ok: true, exp: ticketExp, serverNow: Date.now() });
      expect(client.data.exp).toBeGreaterThan(ticketExp);
      jest.advanceTimersByTime(ticketExp * 1000 - Date.now() - 1);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it("acks a helper the credential exp when it comes before the ticket's and drops there", async () => {
      const { client, ticketExp } = await attachedHelper(harness);

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(OUTSIDER_USER_ID, { ttlMs: 15 * 60_000 }),
      });

      const credentialExp = Math.floor((START + 15 * 60_000) / 1000);
      expect(credentialExp).toBeLessThan(ticketExp);
      expect(ack).toEqual({
        ok: true,
        exp: credentialExp,
        serverNow: Date.now(),
      });
      jest.advanceTimersByTime(credentialExp * 1000 - Date.now() - 1);
      expect(client.disconnect).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
    });

    it('acks TOKEN_EXPIRED and keeps the old timer for a socket that left while the checks awaited', async () => {
      const client = await connect(harness, 'socket-player');
      const handshakeTimer = client.data.expiryTimer;
      harness.refreshTokens.exists.mockImplementationOnce(() => {
        client.connected = false;
        return Promise.resolve(true);
      });

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(PLAYER_USER_ID),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'TOKEN_EXPIRED',
        serverNow: Date.now(),
      });
      expect(client.data.expiryTimer).toBe(handshakeTimer);
      expect(client.emit).not.toHaveBeenCalled();
    });

    it('acks TOKEN_EXPIRED and drops when the renewed exp already passed', async () => {
      const client = await connect(harness, 'socket-player');

      const ack = await harness.gateway.handleReauth(asClient(client), {
        ticket: mintTicket(PLAYER_USER_ID, { ttlMs: 0 }),
      });

      expect(ack).toEqual({
        ok: false,
        code: 'TOKEN_EXPIRED',
        serverNow: Date.now(),
      });
      expect(exceptionsOf(client)).toEqual([TOKEN_EXPIRED_FRAME]);
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('session revoked', () => {
    it('signs out the named device with a frame, drops a pre-claim socket silently and keeps the rest', async () => {
      const revokedDevice = await connect(harness, 'socket-revoked');
      harness.claimsOverride.set(PLAYER_USER_ID, { sid: 'family-other' });
      const otherDevice = await connect(harness, 'socket-other');
      harness.claimsOverride.set(PLAYER_USER_ID, { sid: undefined });
      const preClaimDevice = await connect(harness, 'socket-pre-claim');
      harness.claimsOverride.delete(PLAYER_USER_ID);
      const otherMember = await connect(harness, 'socket-host', HOST_USER_ID);
      const screen = await connectScreen(
        harness,
        'socket-tv',
        mintScreenTicket(harness),
      );

      harness.gateway.handleSessionRevoked({
        userId: PLAYER_USER_ID,
        sessionId: `family-${PLAYER_USER_ID}`,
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
      expect(screen.disconnect).not.toHaveBeenCalled();
    });

    it("drops every one of the member's sockets with no frame when no device is named", async () => {
      const first = await connect(harness, 'socket-first');
      const second = await connect(harness, 'socket-second');
      const otherMember = await connect(harness, 'socket-host', HOST_USER_ID);

      harness.gateway.handleSessionRevoked({ userId: PLAYER_USER_ID });

      expect(first.emit).not.toHaveBeenCalled();
      expect(first.disconnect).toHaveBeenCalledWith(true);
      expect(second.emit).not.toHaveBeenCalled();
      expect(second.disconnect).toHaveBeenCalledWith(true);
      expect(otherMember.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('lockdown', () => {
    it('disconnects every socket through the namespace with no frame and a warn line', async () => {
      const member = await connect(harness, 'socket-player');
      const screen = await connectScreen(
        harness,
        'socket-tv',
        mintScreenTicket(harness),
      );
      const warnSpy = jest.spyOn(Logger.prototype, 'warn');

      harness.gateway.handleLockdownEnabled();

      expect(harness.disconnectSockets).toHaveBeenCalledWith(true);
      expect(member.emit).not.toHaveBeenCalled();
      expect(screen.emit).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        'Lockdown enabled: disconnecting Pulse Live sockets',
      );
    });
  });

  describe('disconnect and sweep', () => {
    it('clears the expiry timer, so a gone socket gets no TOKEN_EXPIRED', async () => {
      harness.claimsOverride.set(PLAYER_USER_ID, { exp: nowInSeconds() + 60 });
      const client = await connect(harness, 'socket-player');

      harness.gateway.handleDisconnect(asClient(client));
      jest.advanceTimersByTime(120_000);

      expect(client.emit).not.toHaveBeenCalled();
    });

    it('clears the attach and time:ping buckets by socket id and no member bucket', async () => {
      const clearSpy = jest.spyOn(TokenBucketLimiter.prototype, 'clear');
      const client = await connect(harness, 'socket-player');

      harness.gateway.handleDisconnect(asClient(client));

      expect(clearSpy).toHaveBeenCalledTimes(2);
      for (const call of clearSpy.mock.calls) {
        expect(call).toEqual(['socket-player']);
      }
    });

    it('starts a fresh time:ping bucket for a socket id seen again', async () => {
      const client = await connect(harness, 'socket-player');
      for (let attempt = 1; attempt <= 11; attempt += 1) {
        await harness.gateway.handleTimePing(asClient(client), {
          clientSentAt: attempt,
        });
      }
      expect(pongsOf(client)).toHaveLength(10);

      harness.gateway.handleDisconnect(asClient(client));
      client.disconnect(true);
      const again = await connect(harness, 'socket-player');
      await harness.gateway.handleTimePing(asClient(again), {
        clientSentAt: 12,
      });

      expect(pongsOf(again)).toEqual([
        [
          'time:pong',
          { clientSentAt: 12, serverReceivedAt: START, serverSentAt: START },
        ],
      ]);
    });

    it('clears the latency probe interval', async () => {
      const client = await attachedAs(
        harness,
        'socket-player',
        PLAYER_USER_ID,
        'player',
      );
      expect(client.data.latencyProbeTimer).toBeDefined();
      const probeCount = client.probes.length;

      harness.gateway.handleDisconnect(asClient(client));
      jest.advanceTimersByTime(QUIZSHOW_LIMITS.latencyProbeIntervalMs * 2);

      expect(client.data.latencyProbeTimer).toBeUndefined();
      expect(client.probes).toHaveLength(probeCount);
    });

    it('sweeps every limiter on the sweep interval', () => {
      harness.gateway.onModuleInit();
      const sweepSpy = jest.spyOn(TokenBucketLimiter.prototype, 'sweepIdle');

      jest.advanceTimersByTime(SWEEP_INTERVAL_MS - 1);
      expect(sweepSpy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);

      expect(sweepSpy).toHaveBeenCalledTimes(LIMITER_COUNT);
      expect(new Set(sweepSpy.mock.instances).size).toBe(LIMITER_COUNT);
      for (const call of sweepSpy.mock.calls) {
        expect(call).toEqual([START + SWEEP_INTERVAL_MS]);
      }
      jest.advanceTimersByTime(SWEEP_INTERVAL_MS);
      expect(sweepSpy).toHaveBeenCalledTimes(LIMITER_COUNT * 2);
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
