import {
  STUDIO_PLAY_DAILY_LIMIT_PER_TRACK,
  STUDIO_PLAY_STREAM_MARKER_MAX_MILLISECONDS,
  StudioPlayGate,
} from './studio-play-gate';

const MEMBER = '11111111-1111-4111-8111-111111111111';
const OTHER_MEMBER = '22222222-2222-4222-8222-222222222222';
const TRACK = '33333333-3333-4333-8333-333333333333';
const OTHER_TRACK = '44444444-4444-4444-8444-444444444444';

/** Comfortably past every call in a test that starts near time 0. */
const FAR_EXPIRY = new Date(10 * 60 * 60_000).toISOString();
const DAY_MILLISECONDS = 24 * 60 * 60_000;
const STREAM_LIFETIME_MILLISECONDS = 10 * 60_000;

describe('StudioPlayGate', () => {
  let gate: StudioPlayGate;

  /** Issues a stream to the member for the track, then reports a play. */
  const streamThenAdmit = (
    userId: string,
    trackId: string,
    nowMilliseconds: number,
  ) => {
    const expiresAt = new Date(
      nowMilliseconds + STREAM_LIFETIME_MILLISECONDS,
    ).toISOString();
    gate.recordIssuedStream(userId, trackId, expiresAt, nowMilliseconds);
    return gate.admit(userId, trackId, nowMilliseconds);
  };

  beforeEach(() => {
    gate = new StudioPlayGate();
  });

  it('admits the first call and refuses a second inside 25 seconds', () => {
    expect([
      streamThenAdmit(MEMBER, TRACK, 0),
      streamThenAdmit(MEMBER, TRACK, 24_999),
      streamThenAdmit(MEMBER, TRACK, 50_000),
    ]).toEqual(['admitted', 'too_soon', 'admitted']);
  });

  it('claims the slot synchronously, so a second call in the same millisecond is too soon', () => {
    expect([
      streamThenAdmit(MEMBER, TRACK, 1000),
      streamThenAdmit(MEMBER, TRACK, 1000),
    ]).toEqual(['admitted', 'too_soon']);
  });

  it('throttles the fifth call inside a rolling minute', () => {
    expect(
      [0, 1000, 2000, 3000, 4000].map((time) =>
        streamThenAdmit(MEMBER, TRACK, time),
      ),
    ).toEqual(['admitted', 'too_soon', 'too_soon', 'too_soon', 'throttled']);
  });

  it('admits again once the minute has rolled past every earlier call', () => {
    for (const time of [0, 1000, 2000, 3000, 4000]) {
      streamThenAdmit(MEMBER, TRACK, time);
    }
    expect(streamThenAdmit(MEMBER, TRACK, 64_001)).toBe('admitted');
  });

  it('keeps each member on their own slot', () => {
    expect([
      streamThenAdmit(MEMBER, TRACK, 0),
      streamThenAdmit(OTHER_MEMBER, TRACK, 0),
    ]).toEqual(['admitted', 'admitted']);
  });

  it('drops every entry older than a minute', () => {
    streamThenAdmit(MEMBER, TRACK, 0);
    gate.dropExpiredEntries(60_001);
    expect(gate.trackedMemberCount()).toBe(0);
  });

  // ENG-726: a play counts only against a stream issued to that account.
  describe('issued-stream marker', () => {
    it('refuses a play of a track no stream was issued for', () => {
      expect(gate.admit(MEMBER, TRACK, 0)).toBe('no_stream');
    });

    it('refuses a play when the stream went to another member', () => {
      gate.recordIssuedStream(OTHER_MEMBER, TRACK, FAR_EXPIRY, 0);
      expect(gate.admit(MEMBER, TRACK, 0)).toBe('no_stream');
    });

    it('refuses a play when the stream was for another track', () => {
      gate.recordIssuedStream(MEMBER, OTHER_TRACK, FAR_EXPIRY, 0);
      expect(gate.admit(MEMBER, TRACK, 0)).toBe('no_stream');
    });

    it('uses the marker up, so a second play needs a second stream read', () => {
      gate.recordIssuedStream(MEMBER, TRACK, FAR_EXPIRY, 0);
      expect([
        gate.admit(MEMBER, TRACK, 0),
        gate.admit(MEMBER, TRACK, 30_000),
      ]).toEqual(['admitted', 'no_stream']);
      gate.recordIssuedStream(MEMBER, TRACK, FAR_EXPIRY, 60_000);
      expect(gate.admit(MEMBER, TRACK, 60_000)).toBe('admitted');
    });

    it('refuses a play once the stream URL has expired', () => {
      gate.recordIssuedStream(
        MEMBER,
        TRACK,
        new Date(15 * 60_000).toISOString(),
        0,
      );
      expect(gate.admit(MEMBER, TRACK, 15 * 60_000)).toBe('no_stream');
    });

    it('bounds a far-off or unreadable expiry', () => {
      gate.recordIssuedStream(MEMBER, TRACK, 'not a date', 0);
      expect(
        gate.admit(MEMBER, TRACK, STUDIO_PLAY_STREAM_MARKER_MAX_MILLISECONDS),
      ).toBe('no_stream');
    });

    it('matches the track id whatever its case', () => {
      gate.recordIssuedStream(MEMBER, TRACK.toUpperCase(), FAR_EXPIRY, 0);
      expect(gate.admit(MEMBER, TRACK, 0)).toBe('admitted');
    });

    it('keeps the marker for a play the plausibility window refuses', () => {
      streamThenAdmit(MEMBER, OTHER_TRACK, 0);
      gate.recordIssuedStream(MEMBER, TRACK, FAR_EXPIRY, 10_000);
      expect([
        gate.admit(MEMBER, TRACK, 10_000),
        gate.admit(MEMBER, TRACK, 30_000),
      ]).toEqual(['too_soon', 'admitted']);
    });

    it('drops expired markers', () => {
      gate.recordIssuedStream(MEMBER, TRACK, new Date(60_000).toISOString(), 0);
      expect(gate.trackedPlayKeyCount()).toBe(1);
      gate.dropExpiredEntries(60_000);
      expect(gate.trackedPlayKeyCount()).toBe(0);
    });
  });

  // ENG-726: one account cannot point its allowance at one track.
  describe('daily limit per track', () => {
    /** Admits the limit's worth of plays, a minute apart, from time 0. */
    const reachDailyLimit = () =>
      Array.from(
        { length: STUDIO_PLAY_DAILY_LIMIT_PER_TRACK },
        (_slot, index) => streamThenAdmit(MEMBER, TRACK, index * 60_000),
      );

    it('counts at most the limit of plays of one track in a UTC day', () => {
      expect(
        reachDailyLimit().every((decision) => decision === 'admitted'),
      ).toBe(true);
      expect(
        streamThenAdmit(
          MEMBER,
          TRACK,
          STUDIO_PLAY_DAILY_LIMIT_PER_TRACK * 60_000,
        ),
      ).toBe('daily_limit');
    });

    it('still counts other tracks and other members that day', () => {
      reachDailyLimit();
      const afterLimit = STUDIO_PLAY_DAILY_LIMIT_PER_TRACK * 60_000;
      expect([
        streamThenAdmit(MEMBER, OTHER_TRACK, afterLimit),
        streamThenAdmit(OTHER_MEMBER, TRACK, afterLimit),
      ]).toEqual(['admitted', 'admitted']);
    });

    it('counts the track again on the next UTC day', () => {
      reachDailyLimit();
      expect(streamThenAdmit(MEMBER, TRACK, DAY_MILLISECONDS)).toBe('admitted');
    });

    it('drops the counts of past days', () => {
      streamThenAdmit(MEMBER, TRACK, 0);
      expect(gate.trackedPlayKeyCount()).toBe(1);
      gate.dropExpiredEntries(DAY_MILLISECONDS);
      expect(gate.trackedPlayKeyCount()).toBe(0);
    });
  });
});
