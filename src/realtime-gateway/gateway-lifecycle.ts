/**
 * The gateway lifecycle: one module owning what every authenticated socket.io
 * gateway does around its command handlers. A gateway builds one in its
 * constructor from its own collaborators and a Socket profile
 * (`GatewaySocketProfile`), then delegates its Nest callbacks to it.
 *
 * Behind the interface: the handshake (origin is the decorator's job; here
 * the credential read, the cookie or `auth.token` fallback, the pinned HS256
 * verify, the handshake bucket on the verified user before any database
 * read, the live user row, the profile's member check, the lockout and the
 * refresh-token family), the admission promise stored before the first
 * await, the device ticket route, `session:reauth` with a single-use socket
 * ticket and its bucket, the chained expiry timer, the session-revoked and
 * lockdown drops, the limiter registry with its idle sweep and the per-socket
 * bucket cleanup on disconnect.
 *
 * Single replica, like every gateway: the drops reach the sockets this
 * process holds.
 */
import { IsNull, MoreThan } from 'typeorm';
import { parseCookie } from 'cookie';
import { socketTicketService } from '../auth/socket-ticket.service';
import type { UserSessionRevokedEvent } from '../chat/session.events';
import {
  buildChatWsErrorFrame,
  ChatWsException,
  type ChatWsErrorCode,
  type ChatWsErrorFrame,
} from '../chat/ws-error';
import { TokenBucketLimiter } from '../chat/ws-rate-limiter';
import { DEFAULT_LOCKDOWN_MESSAGE } from '../common/lockdown.constants';
import { reportBackgroundError } from '../common/report-background-error';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { armChainedExpiry } from './chained-expiry';
import type {
  AdmittableUser,
  GatewayLifecyclePorts,
  GatewaySocketProfile,
  LifecycleSocket,
  LifecycleSocketData,
  MemberCommit,
  ReauthAnswer,
} from './gateway-lifecycle.types';

/** Thrown when the lifecycle's own handshake or reauth reaches the live user
 *  row on a gateway that left the users port out (chat runs its own). The
 *  handshake still answers `SERVER_ERROR`; its log line names this cause. */
export class MissingUsersPortError extends Error {
  constructor() {
    super('the users port is missing from the gateway lifecycle');
    this.name = 'MissingUsersPortError';
  }
}

/**
 * The live-row rule every gateway applies at the handshake and at
 * `session:reauth`: no row (a removed member) is refused `UNAUTHORIZED`; a
 * row whose status is not Active (banned, suspended, pending) is refused
 * `SESSION_REVOKED`, so a ban lands while the credential still claims the
 * old status. Returns the row it admitted. Exported for a gateway that reads
 * the row itself (chat).
 */
export function admittableUserOf<Row extends AdmittableUser>(
  user: Row | null,
): Row {
  if (!user) throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
  if (user.status !== UserStatus.Active) {
    throw new ChatWsException('SESSION_REVOKED', 'Unauthorized');
  }
  return user;
}

/** Verified access-token claims the handshake reads. */
interface AccessTokenClaims {
  sub: string;
  status: UserStatus;
  exp: number;
  sid?: string;
}

export class GatewayLifecycle<
  Data extends LifecycleSocketData,
  LimiterName extends string,
  DomainRefusal extends object = never,
> {
  /** The gateway's own buckets, by the names its profile declared. */
  readonly limiters: Readonly<Record<LimiterName, TokenBucketLimiter>>;
  private readonly handshakeLimiter: TokenBucketLimiter;
  private readonly reauthLimiter: TokenBucketLimiter;
  /** Every bucket in sweep order: handshake, reauth, then the profile's. */
  private readonly sweptLimiters: readonly TokenBucketLimiter[];
  private readonly perSocketLimiters: readonly TokenBucketLimiter[];
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly profile: GatewaySocketProfile<
      Data,
      LimiterName,
      DomainRefusal
    >,
    private readonly ports: GatewayLifecyclePorts,
  ) {
    this.handshakeLimiter = new TokenBucketLimiter(profile.rates.handshake);
    this.reauthLimiter = new TokenBucketLimiter(profile.rates.reauth);
    const limiters = {} as Record<LimiterName, TokenBucketLimiter>;
    const perSocketLimiters: TokenBucketLimiter[] = [];
    const limiterNames = Object.keys(profile.limiters) as LimiterName[];
    for (const limiterName of limiterNames) {
      const spec = profile.limiters[limiterName];
      const limiter = new TokenBucketLimiter(spec.rate);
      limiters[limiterName] = limiter;
      if (spec.keyedBy === 'socket') perSocketLimiters.push(limiter);
    }
    this.limiters = limiters;
    this.perSocketLimiters = perSocketLimiters;
    this.sweptLimiters = [
      this.handshakeLimiter,
      this.reauthLimiter,
      ...limiterNames.map((limiterName) => limiters[limiterName]),
    ];
  }

  /** Starts the idle sweep: every bucket, then the profile's `afterSweep`. */
  startSweeps(): void {
    const timer = setInterval(() => {
      const now = Date.now();
      for (const limiter of this.sweptLimiters) limiter.sweepIdle(now);
      this.profile.sweep.afterSweep?.(now);
    }, this.profile.sweep.intervalMs);
    timer.unref?.();
    this.sweepTimer = timer;
  }

  stopSweeps(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * The handshake. Stores the admission promise on the socket before the
   * first await (Nest binds the message handlers right after this starts),
   * then waits for the verdict. A refusal sends its `exception` frame and
   * drops the socket; the promise never rejects.
   */
  async connect(client: LifecycleSocket<Data>): Promise<void> {
    client.data.admission = this.admit(client);
    await client.data.admission;
  }

  /** Clears the expiry timer and every per-socket bucket of a socket that
   *  is gone. Member buckets stay until the sweep reclaims them. */
  release(client: LifecycleSocket<Data>): void {
    if (client.data.expiryTimer) clearTimeout(client.data.expiryTimer);
    for (const limiter of this.perSocketLimiters) limiter.clear(client.id);
  }

  /** Spends one handshake token for `key`; false when the bucket is empty.
   *  For a gateway that runs its own handshake on this bucket (chat). */
  tryConsumeHandshake(key: string): boolean {
    return this.handshakeLimiter.tryConsume(key);
  }

  /** Spends one `session:reauth` token for `key`; false when the bucket is
   *  empty. For a gateway that runs its own reauth on this bucket (chat). */
  tryConsumeReauth(key: string): boolean {
    return this.reauthLimiter.tryConsume(key);
  }

  /** The admitted user id; throws `UNAUTHORIZED` when there is none. An
   *  admitted socket's id is read with no await; one still in its handshake
   *  waits for the verdict. */
  async admittedUserId(client: LifecycleSocket<Data>): Promise<string> {
    const userId = client.data.userId ?? (await client.data.admission) ?? null;
    if (userId === null) {
      throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
    }
    return userId;
  }

  /**
   * Clears any pending leg and arms the drop at `exp` (epoch seconds).
   * True when armed; false when `exp` had passed and the socket was dropped
   * now with `TOKEN_EXPIRED`.
   */
  armExpiry(client: LifecycleSocket<Data>, exp: number): boolean {
    if (client.data.expiryTimer) clearTimeout(client.data.expiryTimer);
    return armChainedExpiry(client.data, exp, () =>
      this.dropForExpiredCredential(client),
    );
  }

  /** The profile's `beforeExpiredCredentialDrop`, `exception TOKEN_EXPIRED`,
   *  then the drop. */
  dropForExpiredCredential(client: LifecycleSocket<Data>): void {
    this.profile.beforeExpiredCredentialDrop?.(client.data);
    client.emit(
      'exception',
      buildChatWsErrorFrame('TOKEN_EXPIRED', 'Token expired'),
    );
    client.disconnect(true);
  }

  /**
   * `session:reauth` with a single-use socket ticket, in this order: the
   * admission, the reauth bucket on the user, the profile's gate, the ticket
   * (its user and the status it was minted with), the live row, the
   * profile's member check, the lockout and the refresh-token family. A
   * refusal is logged, ends the socket the way the profile's `reauthDrop`
   * names for its code, and answers `{ ok: false, code }`. A renewal writes
   * the credential, commits the member check and moves the drop to the
   * profile's connection ceiling.
   */
  async reauth(
    client: LifecycleSocket<Data>,
    ticket: string,
  ): Promise<ReauthAnswer<DomainRefusal>> {
    const userId = client.data.userId ?? (await client.data.admission) ?? null;
    if (userId === null) return { ok: false, code: 'UNAUTHORIZED' };
    if (!this.reauthLimiter.tryConsume(userId)) {
      return { ok: false, code: 'RATE_LIMITED' };
    }
    const gateRefusal = this.profile.reauthGate?.(client) ?? null;
    if (gateRefusal !== null) {
      this.dropForExpiredCredential(client);
      return gateRefusal;
    }
    const checkStartedAt = Date.now();
    let exp: number;
    let familyId: string | undefined;
    let commit: MemberCommit<Data>;
    try {
      const record = socketTicketService.redeem(ticket, userId);
      if (record === null || record.userId !== userId) {
        throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
      }
      if (record.status !== UserStatus.Active) {
        throw new ChatWsException('SESSION_REVOKED', 'Unauthorized');
      }
      const user = await this.loadAdmittableUser(userId);
      commit = await this.profile.checkMember(
        user,
        'reauth',
        client,
        checkStartedAt,
      );
      await this.assertNotLockedOut(user.role);
      await this.assertSessionLive(record.sessionId);
      exp = record.exp;
      familyId = record.sessionId;
    } catch (error: unknown) {
      const code: ChatWsErrorCode =
        error instanceof ChatWsException ? error.code : 'SERVER_ERROR';
      this.ports.logger.debug(
        this.profile.logLines.reauthRefused(code, userId, client.id),
      );
      this.endRefusedReauth(client, code, error);
      return { ok: false, code };
    }
    // The socket may have gone while the checks above awaited; a dead socket arms no timer.
    if (!client.connected) return { ok: false, code: 'TOKEN_EXPIRED' };
    if (client.data.expiryTimer) clearTimeout(client.data.expiryTimer);
    client.data.exp = exp;
    client.data.familyId = familyId;
    commit(client.data);
    const ceiling = this.profile.connectionCeilingOf(client.data);
    if (!this.armExpiry(client, ceiling)) {
      return (
        this.profile.ceilingPassedRefusal?.(client, ceiling) ?? {
          ok: false,
          code: 'TOKEN_EXPIRED',
        }
      );
    }
    return { ok: true, exp: ceiling };
  }

  /**
   * A signed-out device (a family id) gets `SESSION_REVOKED` and is dropped;
   * a socket whose token predates the `sid` claim is dropped with no frame;
   * every other revocation drops all of the member's sockets with no frame
   * and lets the handshake decide. Never throws.
   */
  dropRevokedSessions(payload: UserSessionRevokedEvent): void {
    try {
      const frame = buildChatWsErrorFrame(
        'SESSION_REVOKED',
        'This device was signed out',
      );
      for (const memberSocket of this.liveSockets()) {
        if (memberSocket.data.userId !== payload.userId) continue;
        if (!payload.sessionId) {
          memberSocket.disconnect(true);
        } else if (memberSocket.data.familyId === payload.sessionId) {
          memberSocket.emit('exception', frame);
          memberSocket.disconnect(true);
        } else if (memberSocket.data.familyId === undefined) {
          memberSocket.disconnect(true);
        }
      }
    } catch (error) {
      reportBackgroundError(
        this.ports.logger,
        this.profile.errorReportKeys.sessionRevoked,
        error,
      );
    }
  }

  /**
   * `dropRevokedSessions` for a gateway whose profile scopes the drop to a
   * member room (`memberRoomRevoke`): a revocation with no family drops the
   * whole room with no frame; a named family gets `SESSION_REVOKED` and is
   * dropped; a socket with no family is dropped with no frame; every other
   * socket stays. The room's sockets are fetched through the adapter, so this
   * resolves once the drops ran. Never rejects. With no `memberRoomRevoke` it
   * runs `dropRevokedSessions`.
   */
  async dropRevokedSessionsInMemberRoom(
    payload: UserSessionRevokedEvent,
  ): Promise<void> {
    const memberRoomRevoke = this.profile.memberRoomRevoke;
    if (memberRoomRevoke === undefined) {
      this.dropRevokedSessions(payload);
      return;
    }
    try {
      const room = memberRoomRevoke.roomOf(payload.userId);
      if (!payload.sessionId) {
        this.ports.namespace()?.in(room).disconnectSockets(true);
        return;
      }
      const frame = buildChatWsErrorFrame(
        'SESSION_REVOKED',
        'This device was signed out',
      );
      const roomSockets = await this.ports.namespace()?.in(room).fetchSockets();
      for (const roomSocket of roomSockets ?? []) {
        const familyId = memberRoomRevoke.familyIdOf(roomSocket.data as Data);
        if (familyId === payload.sessionId) {
          roomSocket.emit('exception', frame);
          roomSocket.disconnect(true);
        } else if (familyId === undefined) {
          roomSocket.disconnect(true);
        }
      }
    } catch (error) {
      reportBackgroundError(
        this.ports.logger,
        this.profile.errorReportKeys.sessionRevoked,
        error,
      );
    }
  }

  /**
   * Lockdown is the platform kill switch: the profile's `lockdownDrop` names
   * which sockets go, and the handshake decides who comes back. Dropping
   * every socket runs before the first await. Never rejects.
   */
  async dropForLockdown(): Promise<void> {
    const lockdownDrop = this.profile.lockdownDrop;
    try {
      if (lockdownDrop.kind === 'everySocket') {
        this.ports.logger.warn(lockdownDrop.logLine);
        this.ports.namespace()?.disconnectSockets(true);
        return;
      }
      const droppedSockets = this.liveSockets().filter((socket) =>
        lockdownDrop.isDropped(socket.data),
      );
      if (droppedSockets.length === 0) return;
      this.ports.logger.warn(lockdownDrop.logLine(droppedSockets.length));
      let lockdownMessage = DEFAULT_LOCKDOWN_MESSAGE;
      try {
        lockdownMessage =
          (await this.ports.platformSettings.get()).lockdownMessage ||
          DEFAULT_LOCKDOWN_MESSAGE;
      } catch {
        // The drop matters more than the wording; the default copy stands in.
      }
      const frame = buildChatWsErrorFrame('PLATFORM_LOCKED', lockdownMessage);
      for (const socket of droppedSockets) {
        socket.emit('exception', frame);
        socket.disconnect(true);
      }
    } catch (error) {
      reportBackgroundError(
        this.ports.logger,
        this.profile.errorReportKeys.lockdownEnabled,
        error,
      );
    }
  }

  /** `exception` with the refusal's frame, then the drop. */
  refuseHandshake(
    client: LifecycleSocket<Data>,
    frame: ChatWsErrorFrame,
  ): void {
    client.emit('exception', frame);
    client.disconnect(true);
  }

  private async admit(client: LifecycleSocket<Data>): Promise<string | null> {
    const credential = this.profile.credentialOf(client);
    if (credential.kind === 'closed') {
      this.refuseHandshake(client, credential.frame);
      return null;
    }
    if (credential.kind === 'deviceTicket') {
      return this.admitDevice(client, credential.ticket);
    }
    try {
      const claims = await this.verifyHandshakeToken(client);
      // Metered on the verified user id, before any database read.
      if (!this.handshakeLimiter.tryConsume(claims.sub)) {
        throw new ChatWsException(
          'RATE_LIMITED',
          'You are reconnecting too quickly',
        );
      }
      const checkStartedAt = Date.now();
      const user = await this.loadAdmittableUser(claims.sub);
      const commit = await this.profile.checkMember(
        user,
        'handshake',
        client,
        checkStartedAt,
      );
      await this.assertNotLockedOut(user.role);
      await this.assertSessionLive(claims.sid);
      // The client may have gone while the checks above awaited.
      if (!client.connected) return null;
      client.data.userId = user.id;
      client.data.exp = claims.exp;
      client.data.familyId = claims.sid;
      commit(client.data);
      if (!this.armExpiry(client, claims.exp)) {
        // The token's exp passed during the checks: the dropped socket keeps
        // no credential fields, so nothing later reads it as admitted.
        client.data.userId = undefined;
        client.data.exp = undefined;
        client.data.familyId = undefined;
        return null;
      }
      return user.id;
    } catch (error: unknown) {
      return this.refuseHandshakeError(client, error);
    }
  }

  /**
   * A paired device's handshake: the ticket, a bucket on the profile's key,
   * the lockout for the role the ticket stands for, then the mark and the
   * expiry at the ticket's `exp`. The admission resolves to null, since the
   * socket has no member; the mark is what admits it. The ticket never
   * reaches a log.
   */
  private async admitDevice(
    client: LifecycleSocket<Data>,
    ticket: string,
  ): Promise<null> {
    try {
      const verifyDeviceTicket = this.profile.verifyDeviceTicket;
      if (verifyDeviceTicket === undefined) {
        throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
      }
      const device = verifyDeviceTicket(ticket);
      if (!this.handshakeLimiter.tryConsume(device.limiterKey)) {
        throw new ChatWsException(
          'RATE_LIMITED',
          'You are reconnecting too quickly',
        );
      }
      await this.assertNotLockedOut(device.lockoutRole);
      // The client may have gone while the check above awaited.
      if (!client.connected) return null;
      device.mark(client.data);
      client.data.exp = device.exp;
      if (!this.armExpiry(client, device.exp)) {
        device.unmark(client.data);
        client.data.exp = undefined;
      }
      return null;
    } catch (error: unknown) {
      return this.refuseHandshakeError(client, error);
    }
  }

  /** Sends the transport refusal a failed handshake earned; anything
   *  unexpected reads as `SERVER_ERROR`. */
  private refuseHandshakeError(
    client: LifecycleSocket<Data>,
    error: unknown,
  ): null {
    if (error instanceof ChatWsException) {
      const frame = error.getError() as ChatWsErrorFrame;
      this.ports.logger.debug(
        this.profile.logLines.handshakeRefused(frame, client.id),
      );
      this.refuseHandshake(client, frame);
      return null;
    }
    const failedLine = this.profile.logLines.handshakeFailed(client.id);
    this.ports.logger.error(
      error instanceof MissingUsersPortError
        ? `${failedLine}: ${error.message}`
        : failedLine,
    );
    this.refuseHandshake(
      client,
      buildChatWsErrorFrame('SERVER_ERROR', 'Internal server error'),
    );
    return null;
  }

  private endRefusedReauth(
    client: LifecycleSocket<Data>,
    code: ChatWsErrorCode,
    error: unknown,
  ): void {
    const drop = this.profile.reauthDrop[code];
    if (drop === 'lostAccess' && this.profile.onLostAccess !== undefined) {
      this.profile.onLostAccess(client);
      return;
    }
    if (drop === 'refusalFrame' && error instanceof ChatWsException) {
      this.refuseHandshake(client, error.getError() as ChatWsErrorFrame);
      return;
    }
    this.dropForExpiredCredential(client);
  }

  /** Signature, pinned algorithm and the claims-level status. */
  private async verifyHandshakeToken(
    client: LifecycleSocket<Data>,
  ): Promise<AccessTokenClaims> {
    const fromAuth = client.handshake.auth?.token as string | undefined;
    const fromCookie = parseCookie(client.handshake.headers.cookie ?? '')[
      'access_token'
    ];
    const rawToken = fromAuth ?? fromCookie;
    if (!rawToken) throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
    const secret = this.ports.config.getOrThrow<string>('auth.jwtAccessSecret');
    let claims: AccessTokenClaims;
    try {
      claims = await this.ports.jwt.verifyAsync<AccessTokenClaims>(rawToken, {
        secret,
        algorithms: ['HS256'],
      });
    } catch {
      throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
    }
    if (claims.status !== UserStatus.Active) {
      throw new ChatWsException('SESSION_REVOKED', 'Unauthorized');
    }
    return claims;
  }

  /** The row's status, read live, so a ban lands even while the credential carries the old claim. */
  private async loadAdmittableUser(userId: string): Promise<AdmittableUser> {
    const users = this.ports.users;
    if (users === undefined) throw new MissingUsersPortError();
    const user = await users.findOne({
      where: { id: userId },
      select: { id: true, role: true, status: true },
    });
    return admittableUserOf(user);
  }

  /**
   * The `PlatformLockdownGuard` predicate: an Admin passes, a moderator when
   * the lockdown allows moderators, anyone else gets `PLATFORM_LOCKED` with
   * the lockdown message. With `adminBeforeSettings` an Admin passes before
   * the settings are read.
   */
  private async assertNotLockedOut(role: UserRole): Promise<void> {
    if (
      this.profile.lockoutOrder === 'adminBeforeSettings' &&
      role === UserRole.Admin
    ) {
      return;
    }
    const settings = await this.ports.platformSettings.get();
    if (!settings.lockdownEnabled) return;
    if (role === UserRole.Admin) return;
    if (role === UserRole.Moderator && settings.lockdownAllowsModerators) {
      return;
    }
    throw new ChatWsException(
      'PLATFORM_LOCKED',
      settings.lockdownMessage || DEFAULT_LOCKDOWN_MESSAGE,
    );
  }

  /** An absent or empty `sid` is a pre-claim token and is admitted; a `sid`
   *  that is not a string is refused `UNAUTHORIZED`; a family that is revoked
   *  or expired is refused `SESSION_REVOKED`. Public for a gateway that runs
   *  its own handshake (chat). */
  async assertSessionLive(familyId: unknown): Promise<void> {
    if (familyId === undefined || familyId === '') return;
    if (typeof familyId !== 'string') {
      throw new ChatWsException('UNAUTHORIZED', 'Unauthorized');
    }
    const isSessionLive = await this.ports.refreshTokens.exists({
      where: {
        familyId,
        revokedAt: IsNull(),
        expiresAt: MoreThan(new Date()),
      },
    });
    if (!isSessionLive) {
      throw new ChatWsException('SESSION_REVOKED', 'Unauthorized');
    }
  }

  /** A copy of the namespace's sockets, so a drop while iterating is safe. */
  private liveSockets(): LifecycleSocket<Data>[] {
    return [...(this.ports.namespace()?.sockets.values() ?? [])].map(
      (socket) => socket as LifecycleSocket<Data>,
    );
  }
}
