import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import type { Logger } from '@nestjs/common';
import type { DefaultEventsMap, Namespace, Socket } from 'socket.io';
import type { Repository } from 'typeorm';
import type { RefreshToken } from '../auth/entities/refresh-token.entity';
import type { ChatWsErrorCode, ChatWsErrorFrame } from '../chat/ws-error';
import type { RateLimitConfig } from '../chat/ws-rate-limiter';
import type { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import type { User, UserRole } from '../users/entities/user.entity';
import type { ExpiryTimerHolder } from './chained-expiry';

/** The fields the gateway lifecycle keeps on every socket. Each gateway's
 *  socket data extends these with its own. */
export interface LifecycleSocketData extends ExpiryTimerHolder {
  /** Resolves to the admitted user id, or null for a refused handshake or a
   *  device socket. Stored before the handshake's first await, so a frame
   *  sent on `connect` waits for the verdict. */
  admission?: Promise<string | null>;
  userId?: string;
  /** Epoch seconds the current credential expires at. */
  exp?: number;
  /** The refresh-token family of the current credential, so a signed-out
   *  device can be found. Undefined for a token minted before the `sid` claim. */
  familyId?: string;
}

export type LifecycleSocket<Data extends LifecycleSocketData> = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  Data
>;

/** What a limiter's buckets are keyed by. A `socket` limiter is keyed by the
 *  socket id and cleared when that socket disconnects; a `member` limiter is
 *  keyed by a user id (or a player or pairing id) and only reclaimed by the
 *  idle sweep, so a reconnect never refills it. */
export type LimiterScope = 'socket' | 'member';

export interface LimiterSpec {
  rate: RateLimitConfig;
  keyedBy: LimiterScope;
}

/**
 * The credential a handshake presents, as the gateway's profile reads it
 * (mirrors the frontend's Credential: a member session or a paired device
 * ticket). `closed` refuses the handshake with the frame before any token
 * work and writes no log line.
 */
export type HandshakeCredential =
  | { kind: 'memberSession' }
  | { kind: 'deviceTicket'; ticket: string }
  | { kind: 'closed'; frame: ChatWsErrorFrame };

/** A verified device ticket: the bucket key the handshake meters, the role
 *  lockdown judges it as, its `exp`, and how the socket is marked admitted. */
export interface DeviceAdmission<Data extends LifecycleSocketData> {
  limiterKey: string;
  lockoutRole: UserRole;
  exp: number;
  mark: (data: Data) => void;
  unmark: (data: Data) => void;
}

/** When a member check runs: at the handshake or at `session:reauth`. */
export type MemberCheckMoment = 'handshake' | 'reauth';

/** Writes a member check's verdict onto the socket once the credential
 *  fields are written and before the expiry is armed. */
export type MemberCommit<Data extends LifecycleSocketData> = (
  data: Data,
) => void;

/** The live user row the lifecycle reads. */
export type AdmittableUser = Pick<User, 'id' | 'role' | 'status'>;

/** Which one of the platform rules a lockout check reads first. The result
 *  only differs when the settings read fails for an Admin. */
export type LockoutOrder = 'adminBeforeSettings' | 'settingsBeforeAdmin';

/**
 * How a refused `session:reauth` ends the socket: `expiredCredential` sends
 * `TOKEN_EXPIRED` and drops it, `refusalFrame` sends the refusal's own
 * `exception` frame and drops it, `lostAccess` hands the socket to the
 * profile's `onLostAccess`.
 */
export type ReauthDrop = 'expiredCredential' | 'refusalFrame' | 'lostAccess';

/** Which sockets a lockdown drops: every socket with no frame, or the
 *  sockets a predicate picks, each with `PLATFORM_LOCKED` and the message. */
export type LockdownDrop<Data extends LifecycleSocketData> =
  | { kind: 'everySocket'; logLine: string }
  | {
      kind: 'matchingSockets';
      isDropped: (data: Data) => boolean;
      logLine: (droppedCount: number) => string;
    };

/**
 * A session-revoked drop scoped to a member's socket.io room, for a gateway
 * that joins every admitted socket to one (chat's `user:<id>`). The room's
 * sockets are fetched through the adapter, and each socket's refresh-token
 * family is read with `familyIdOf` (chat keeps it as `sessionId`).
 */
export interface MemberRoomRevoke<Data extends LifecycleSocketData> {
  roomOf: (userId: string) => string;
  familyIdOf: (data: Data) => string | undefined;
}

export interface GatewayLogLines {
  /** Debug line for a handshake refused with a transport code. */
  handshakeRefused: (frame: ChatWsErrorFrame, socketId: string) => string;
  /** Error line for a handshake that failed with anything else. */
  handshakeFailed: (socketId: string) => string;
  /** Debug line for a refused `session:reauth`. */
  reauthRefused: (
    code: ChatWsErrorCode,
    userId: string,
    socketId: string,
  ) => string;
}

/**
 * Everything a gateway tells the lifecycle about itself: data and small
 * functions (the server side of the frontend's Socket profile).
 * `DomainRefusal` is the gateway's own failure ack a reauth can answer.
 */
export interface GatewaySocketProfile<
  Data extends LifecycleSocketData,
  LimiterName extends string,
  DomainRefusal extends object,
> {
  rates: { handshake: RateLimitConfig; reauth: RateLimitConfig };
  limiters: Record<LimiterName, LimiterSpec>;
  sweep: { intervalMs: number; afterSweep?: (now: number) => void };
  credentialOf: (client: LifecycleSocket<Data>) => HandshakeCredential;
  /** Verifies a device ticket; throws a `ChatWsException` to refuse. */
  verifyDeviceTicket?: (ticket: string) => DeviceAdmission<Data>;
  /** The gateway's own check of a live member, after the row read and
   *  before the lockout. Throws a `ChatWsException` to refuse. */
  checkMember: (
    user: AdmittableUser,
    moment: MemberCheckMoment,
    client: LifecycleSocket<Data>,
    checkStartedAt: number,
  ) => Promise<MemberCommit<Data>>;
  lockoutOrder: LockoutOrder;
  reauthDrop: Record<ChatWsErrorCode, ReauthDrop>;
  onLostAccess?: (client: LifecycleSocket<Data>) => void;
  /** Runs after the reauth bucket and before the ticket is redeemed; a
   *  refusal answers the reauth and the socket is dropped with
   *  `TOKEN_EXPIRED`. */
  reauthGate?: (client: LifecycleSocket<Data>) => DomainRefusal | null;
  /** Epoch seconds the socket is dropped at once the renewed credential is
   *  written. */
  connectionCeilingOf: (data: Data) => number;
  /** The answer when the renewed ceiling had already passed; null answers
   *  `TOKEN_EXPIRED`. */
  ceilingPassedRefusal?: (
    client: LifecycleSocket<Data>,
    ceiling: number,
  ) => DomainRefusal | null;
  lockdownDrop: LockdownDrop<Data>;
  /** Runs on the socket's data right before the expiry drop sends
   *  `TOKEN_EXPIRED`, so the gateway's disconnect handler can tell a planned
   *  drop apart (chat marks it for the presence grace). Absent: nothing runs. */
  beforeExpiredCredentialDrop?: (data: Data) => void;
  /** Read by `dropRevokedSessionsInMemberRoom`; absent, that drop falls back
   *  to `dropRevokedSessions` over the namespace's own sockets. */
  memberRoomRevoke?: MemberRoomRevoke<Data>;
  logLines: GatewayLogLines;
  /** `reportBackgroundError` job names for the two event drops. */
  errorReportKeys: { sessionRevoked: string; lockdownEnabled: string };
}

/** The gateway's own collaborators the lifecycle reads through. */
export interface GatewayLifecyclePorts {
  jwt: JwtService;
  config: ConfigService;
  /** The live user row the handshake and `session:reauth` read. A gateway
   *  that keeps its own handshake and reauth (chat) leaves it out; the
   *  lifecycle's own handshake then refuses with `SERVER_ERROR`. */
  users?: Repository<User>;
  refreshTokens: Repository<RefreshToken>;
  platformSettings: PlatformSettingsService;
  /** The gateway's logger, so log lines keep the gateway's context. */
  logger: Logger;
  /** Read at call time: the namespace is bound after construction. */
  namespace: () => Namespace | undefined;
}

/** What `session:reauth` answers before a gateway stamps it. */
export type ReauthAnswer<DomainRefusal extends object> =
  | { ok: true; exp: number }
  | { ok: false; code: ChatWsErrorCode }
  | DomainRefusal;
