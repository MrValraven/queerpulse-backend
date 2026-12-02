import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { reportBackgroundError } from '../common/report-background-error';

export const STUDIO_PLAY_PLAUSIBILITY_MILLISECONDS = 25_000;
export const STUDIO_PLAY_THROTTLE_WINDOW_MILLISECONDS = 60_000;
export const STUDIO_PLAY_THROTTLE_LIMIT = 4;

/**
 * ENG-726: counted plays per account per track per UTC day. Twenty counted
 * plays of one three-minute song is an hour of that song on repeat, so a
 * listener who loves a track rarely meets it, while one
 * account can no longer point its whole daily allowance (about 3,456 calls)
 * at a single track to inflate its totals, its 100 to 10,000 play milestones
 * or its Top listeners rank. The day is the UTC day `DAILY_PLAY_UPSERT_SQL`
 * counts in.
 */
export const STUDIO_PLAY_DAILY_LIMIT_PER_TRACK = 20;

/**
 * ENG-726: the longest an issued-stream marker lives. A signed stream URL
 * lives for the track's length plus ten minutes, at most six hours
 * (`createPresignedAudioStream`), and the marker follows the URL's own
 * `expiresAt`; this bound only guards against an unreadable or far-off
 * expiry keeping a marker forever.
 */
export const STUDIO_PLAY_STREAM_MARKER_MAX_MILLISECONDS = 6 * 60 * 60_000;

/** Internal answer of the gate; it never reaches the wire. `no_stream`: no
 *  stream of that track was issued to the account recently, or its marker
 *  was already used by a counted play. `daily_limit`: the account already
 *  counted `STUDIO_PLAY_DAILY_LIMIT_PER_TRACK` plays of that track today. */
export type StudioPlayGateDecision =
  'admitted' | 'throttled' | 'too_soon' | 'no_stream' | 'daily_limit';

interface DailyPlayCount {
  utcDay: string;
  count: number;
}

/** Track ids are compared lowercased, so the stream read and the play report
 *  match whatever case the client spelled the uuid in. */
function playKeyOf(userId: string, trackId: string): string {
  return `${userId}:${trackId.toLowerCase()}`;
}

function utcDayOf(nowMilliseconds: number): string {
  return new Date(nowMilliseconds).toISOString().slice(0, 10);
}

/**
 * In-memory gate for play reports. It lives per process and resets on deploy,
 * like the `ThrottlerModule` storage in `app.module.ts` (single replica only).
 * A call that a later step skips still holds its slot, and the same marker
 * serves history on and paused. Every map holds user ids, track ids, days and
 * timestamps only.
 *
 * ENG-726: a play counts only against a stream the account was issued.
 * `GET studio/tracks/:id/stream` records an issued-stream marker per account
 * and track (`recordIssuedStream`) that lives as long as the signed URL, and
 * an admitted play uses it up, so each counted play needs its own stream
 * read. On top, an account counts at most
 * `STUDIO_PLAY_DAILY_LIMIT_PER_TRACK` plays of one track per UTC day.
 */
@Injectable()
export class StudioPlayGate {
  private readonly logger = new Logger(StudioPlayGate.name);
  private readonly recentCallTimes = new Map<string, number[]>();
  private readonly lastAdmittedTimes = new Map<string, number>();
  /** Account and track to the time the issued stream URL expires. */
  private readonly issuedStreamExpiryTimes = new Map<string, number>();
  /** Account and track to the plays counted on the current UTC day. */
  private readonly dailyPlayCounts = new Map<string, DailyPlayCount>();

  /** Notes that a stream URL for the track was issued to the account. A
   *  later issue for the same pair renews the marker to the newer expiry. */
  recordIssuedStream(
    userId: string,
    trackId: string,
    expiresAt: string,
    nowMilliseconds: number = Date.now(),
  ): void {
    const latestExpiry =
      nowMilliseconds + STUDIO_PLAY_STREAM_MARKER_MAX_MILLISECONDS;
    const parsedExpiry = Date.parse(expiresAt);
    const expiryMilliseconds = Number.isFinite(parsedExpiry)
      ? Math.min(parsedExpiry, latestExpiry)
      : latestExpiry;
    if (expiryMilliseconds <= nowMilliseconds) return;
    this.issuedStreamExpiryTimes.set(
      playKeyOf(userId, trackId),
      expiryMilliseconds,
    );
  }

  admit(
    userId: string,
    trackId: string,
    nowMilliseconds: number = Date.now(),
  ): StudioPlayGateDecision {
    const windowStart =
      nowMilliseconds - STUDIO_PLAY_THROTTLE_WINDOW_MILLISECONDS;
    const callTimes = (this.recentCallTimes.get(userId) ?? []).filter(
      (callTime) => callTime > windowStart,
    );
    callTimes.push(nowMilliseconds);
    this.recentCallTimes.set(
      userId,
      callTimes.slice(-(STUDIO_PLAY_THROTTLE_LIMIT + 1)),
    );

    if (callTimes.length > STUDIO_PLAY_THROTTLE_LIMIT) {
      return 'throttled';
    }
    const lastAdmittedTime = this.lastAdmittedTimes.get(userId);
    if (
      lastAdmittedTime !== undefined &&
      nowMilliseconds - lastAdmittedTime < STUDIO_PLAY_PLAUSIBILITY_MILLISECONDS
    ) {
      return 'too_soon';
    }

    const playKey = playKeyOf(userId, trackId);
    const streamExpiry = this.issuedStreamExpiryTimes.get(playKey);
    if (streamExpiry === undefined || streamExpiry <= nowMilliseconds) {
      return 'no_stream';
    }
    const utcDay = utcDayOf(nowMilliseconds);
    const dailyPlayCount = this.dailyPlayCounts.get(playKey);
    const countedToday =
      dailyPlayCount?.utcDay === utcDay ? dailyPlayCount.count : 0;
    if (countedToday >= STUDIO_PLAY_DAILY_LIMIT_PER_TRACK) {
      return 'daily_limit';
    }

    this.lastAdmittedTimes.set(userId, nowMilliseconds);
    this.issuedStreamExpiryTimes.delete(playKey);
    this.dailyPlayCounts.set(playKey, { utcDay, count: countedToday + 1 });
    return 'admitted';
  }

  @Interval('studio-play-gate-prune', STUDIO_PLAY_THROTTLE_WINDOW_MILLISECONDS)
  dropExpiredEntries(nowMilliseconds: number = Date.now()): void {
    try {
      const windowStart =
        nowMilliseconds - STUDIO_PLAY_THROTTLE_WINDOW_MILLISECONDS;
      for (const [userId, callTimes] of this.recentCallTimes) {
        const keptCallTimes = callTimes.filter(
          (callTime) => callTime > windowStart,
        );
        if (keptCallTimes.length === 0) {
          this.recentCallTimes.delete(userId);
        } else {
          this.recentCallTimes.set(userId, keptCallTimes);
        }
      }
      for (const [userId, admittedTime] of this.lastAdmittedTimes) {
        if (admittedTime <= windowStart) {
          this.lastAdmittedTimes.delete(userId);
        }
      }
      for (const [playKey, expiryTime] of this.issuedStreamExpiryTimes) {
        if (expiryTime <= nowMilliseconds) {
          this.issuedStreamExpiryTimes.delete(playKey);
        }
      }
      const utcDay = utcDayOf(nowMilliseconds);
      for (const [playKey, dailyPlayCount] of this.dailyPlayCounts) {
        if (dailyPlayCount.utcDay !== utcDay) {
          this.dailyPlayCounts.delete(playKey);
        }
      }
    } catch (error) {
      reportBackgroundError(this.logger, 'studio-play-gate-prune', error);
    }
  }

  trackedMemberCount(): number {
    return new Set([
      ...this.recentCallTimes.keys(),
      ...this.lastAdmittedTimes.keys(),
    ]).size;
  }

  /** How many account and track pairs hold a stream marker or a count for
   *  today. */
  trackedPlayKeyCount(): number {
    return new Set([
      ...this.issuedStreamExpiryTimes.keys(),
      ...this.dailyPlayCounts.keys(),
    ]).size;
  }
}
