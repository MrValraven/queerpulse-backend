import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { DataSource, EntityManager } from 'typeorm';
import { BLOCKED_TERMS } from '../common/blocked-terms';
import {
  QUIZSHOW_LIMITS,
  QUIZSHOW_WHEEL_SETTINGS_DEFAULTS,
  type QuizshowRoundSettings,
} from './quizshow.contract';
import { createLobbyState } from './quizshow-engine-state';
import { QUIZ_EVENT_GAME_FINISHED } from './quizshow-game-finished.events';
import type {
  QuizshowLiveAnswer,
  QuizshowLivePlayer,
  QuizshowLiveState,
  QuizshowLiveTeam,
  QuizshowLiveVote,
  QuizshowQuestionLogEntry,
} from './quizshow-engine-types';
import {
  buildQuizshowRecap,
  QUIZSHOW_RESTART_REPLAY_PHASES,
  QuizshowPersistenceService,
  toStoredCursor,
} from './quizshow-persistence.service';
import { quizshowHelperNameFromFirstName } from './quizshow-helper-name';
import { streakBonusFor } from './quizshow-scoring';
import type {
  QuizshowRandom,
  QuizshowSessionSnapshot,
  QuizshowSnapshotRound,
} from './quizshow-snapshot';
import {
  emptyWheelProgress,
  type QuizshowWheelProgress,
  type QuizshowWheelState,
} from './quizshow-wheel';

const STARTED_AT = 1_000;
const SESSION_ID = 'session-1';

interface RecordedQuery {
  sql: string;
  params: unknown[];
  transactionNumber: number | null;
}

type Responder = (sql: string, params: unknown[]) => unknown;

function buildService(responder: Responder = () => []) {
  const recordedQueries: RecordedQuery[] = [];
  let transactionCount = 0;
  const run = (
    sql: string,
    params: unknown[] | undefined,
    transactionNumber: number | null,
  ): Promise<unknown> => {
    recordedQueries.push({ sql, params: params ?? [], transactionNumber });
    return Promise.resolve().then(() => responder(sql, params ?? []));
  };
  const dataSource = {
    query: jest.fn((sql: string, params?: unknown[]) => run(sql, params, null)),
    transaction: jest.fn(
      async (work: (manager: EntityManager) => Promise<unknown>) => {
        transactionCount += 1;
        const transactionNumber = transactionCount;
        const manager = {
          query: jest.fn((sql: string, params?: unknown[]) =>
            run(sql, params, transactionNumber),
          ),
        };
        return work(manager as unknown as EntityManager);
      },
    ),
  };
  const eventEmitter = { emit: jest.fn() };
  const service = new QuizshowPersistenceService(
    dataSource as unknown as DataSource,
    eventEmitter as unknown as EventEmitter2,
  );
  return { service, dataSource, recordedQueries, eventEmitter };
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const ROUND_SETTINGS: QuizshowRoundSettings = {
  timeLimitSeconds: 20,
  isSpeedBonusOn: true,
  isJokerAllowed: true,
  writeSeconds: 60,
  voteSeconds: 30,
  ...QUIZSHOW_WHEEL_SETTINGS_DEFAULTS,
  isWarmUp: false,
  talkSeconds: 0,
};

/** The four question fields live v2 added, at their defaults. */
const V2_QUESTION_FIELDS = {
  mediaAlt: { en: '', pt: '' },
  mediaReveal: 'instant' as const,
  revealNote: { en: '', pt: '' },
  numberUnit: { en: '', pt: '' },
};

const QUIZ_ROUND: QuizshowSnapshotRound = {
  id: 'round-quiz',
  kind: 'quiz',
  title: { en: 'Icons', pt: 'Ícones' },
  contentLabel: 'none',
  settings: ROUND_SETTINGS,
  questions: [
    {
      id: 'question-choice',
      type: 'multiple_choice',
      prompt: { en: 'Who sang Believe?', pt: 'Quem cantou Believe?' },
      mediaRef: null,
      mediaUrl: null,
      ...V2_QUESTION_FIELDS,
      timeLimitSeconds: null,
      points: 1000,
      options: [
        { id: 'cher', text: { en: 'Cher', pt: 'Cher' } },
        { id: 'kylie', text: { en: 'Kylie', pt: 'Kylie' } },
      ],
      answer: { correctIndexes: [0] },
      acceptedAnswers: [],
      shownOptions: [
        { id: 'cher', text: { en: 'Cher', pt: 'Cher' } },
        { id: 'kylie', text: { en: 'Kylie', pt: 'Kylie' } },
      ],
    },
    {
      id: 'question-order',
      type: 'order',
      prompt: { en: 'Order the decades', pt: 'Ordena as décadas' },
      mediaRef: null,
      mediaUrl: null,
      ...V2_QUESTION_FIELDS,
      timeLimitSeconds: null,
      points: 1000,
      options: [
        { id: 'sixties', text: { en: '1960s', pt: 'Anos 60' } },
        { id: 'seventies', text: { en: '1970s', pt: 'Anos 70' } },
        { id: 'eighties', text: { en: '1980s', pt: 'Anos 80' } },
      ],
      answer: { orderedIds: ['sixties', 'seventies', 'eighties'] },
      acceptedAnswers: [],
      shownOptions: null,
    },
  ],
};

const LIE_ROUND: QuizshowSnapshotRound = {
  id: 'round-lie',
  kind: 'lie_detector',
  title: { en: 'Lie Detector', pt: 'Detetor de mentiras' },
  contentLabel: 'none',
  settings: ROUND_SETTINGS,
  questions: [
    {
      id: 'question-lie',
      type: 'prompt',
      prompt: {
        en: 'Who is the goddess of pop?',
        pt: 'Quem é a deusa da pop?',
      },
      mediaRef: null,
      mediaUrl: null,
      ...V2_QUESTION_FIELDS,
      timeLimitSeconds: null,
      points: 1000,
      options: [],
      answer: { truth: { en: 'Cher', pt: 'A Cher' } },
      acceptedAnswers: [],
      shownOptions: null,
    },
  ],
};

const CAPTION_ROUND: QuizshowSnapshotRound = {
  id: 'round-caption',
  kind: 'caption_this',
  title: { en: 'Caption This', pt: 'Legenda isto' },
  contentLabel: 'none',
  settings: ROUND_SETTINGS,
  questions: [
    {
      id: 'question-caption',
      type: 'prompt',
      prompt: { en: '', pt: '' },
      mediaRef: 'event-covers/caption.png',
      mediaUrl: null,
      ...V2_QUESTION_FIELDS,
      timeLimitSeconds: null,
      points: 1000,
      options: [],
      answer: null,
      acceptedAnswers: [],
      shownOptions: null,
    },
  ],
};

const SNAPSHOT: QuizshowSessionSnapshot = {
  title: 'Pride night quiz',
  languages: 'both',
  screenLanguage: 'en',
  rounds: [QUIZ_ROUND, LIE_ROUND, CAPTION_ROUND],
  sourceUpdatedAt: '2026-10-19T18:00:00.000Z',
};

function logEntry(
  overrides: Partial<QuizshowQuestionLogEntry> &
    Pick<QuizshowQuestionLogEntry, 'questionId'>,
): QuizshowQuestionLogEntry {
  return {
    roundIndex: 0,
    questionIndex: 0,
    roundKind: 'quiz',
    type: 'multiple_choice',
    openedAt: 10_000,
    revealedAt: 30_000,
    eligibleCount: 2,
    wasSkipped: false,
    ...overrides,
  };
}

const WHEEL_ROUND: QuizshowSnapshotRound = {
  id: 'round-wheel',
  kind: 'wheel',
  title: { en: 'Wheel', pt: 'Roda' },
  contentLabel: 'none',
  settings: { ...ROUND_SETTINGS, wheelPick: 'question', sliceCount: null },
  questions: [],
};

/** Caption This, then a pick-a-question wheel whose slices are the quiz and Lie Detector rounds. */
const WHEEL_SNAPSHOT: QuizshowSessionSnapshot = {
  ...SNAPSHOT,
  rounds: [CAPTION_ROUND, WHEEL_ROUND, QUIZ_ROUND, LIE_ROUND],
};

/** The five settings fields a round stored before the wheel holds. */
const SETTINGS_BEFORE_WHEEL = {
  timeLimitSeconds: 20,
  isSpeedBonusOn: true,
  isJokerAllowed: true,
  writeSeconds: 60,
  voteSeconds: 30,
} as unknown as QuizshowSnapshotRound['settings'];

const SNAPSHOT_BEFORE_WHEEL: QuizshowSessionSnapshot = {
  ...SNAPSHOT,
  rounds: [
    QUIZ_ROUND,
    LIE_ROUND,
    CAPTION_ROUND,
    { ...CAPTION_ROUND, id: 'round-caption-encore' },
  ].map((round) => ({ ...round, settings: SETTINGS_BEFORE_WHEEL })),
};

function wheelSpin() {
  return {
    landedSliceIndex: 1,
    startedAt: 50_000,
    durationMs: 5_500,
    turns: 5,
    jitterSeed: 420,
    startAngle: 0,
  };
}

/** The wheel of `WHEEL_SNAPSHOT` open in `wheel` with a spin in the air. */
function spunWheel(): QuizshowWheelState {
  return {
    wheelRoundIndex: 1,
    pick: 'question',
    sliceRoundIndexes: [2, 3],
    askedCounts: [0, 0],
    pickedCount: 0,
    spinTotal: 3,
    spin: wheelSpin(),
    restAngle: 0,
    playingRoundIndex: null,
    baselineByEntrant: null,
  };
}

function spunWheelProgress(): QuizshowWheelProgress {
  return {
    playedRoundIndexes: [0],
    openedWheelRoundIndexes: [1],
    closedWheelRoundIndexes: [],
    wheel: spunWheel(),
    wheelBonusAward: null,
  };
}

/** A stored cursor in `wheel` on the wheel row of `WHEEL_SNAPSHOT`. */
function storedWheelCursor(overrides: Record<string, unknown>) {
  return {
    phase: 'wheel',
    roundIndex: 1,
    questionIndex: null,
    roundCount: 99,
    phaseStartedAt: 45_000,
    deadline: null,
    extraTimeDeadline: null,
    pausedRemainingMs: null,
    pausedExtraTimeRemainingMs: null,
    isRestartRecovery: false,
    phaseCounter: 10,
    wheelProgress: spunWheelProgress(),
    ...overrides,
  };
}

function lobbyState(
  snapshot: QuizshowSessionSnapshot = SNAPSHOT,
): QuizshowLiveState {
  return createLobbyState({
    sessionId: SESSION_ID,
    eventId: 'event-1',
    eventSlug: 'pride-night',
    eventTitle: 'Pride night',
    kind: 'event',
    gameId: null,
    isAdultsOnly: false,
    hostUserId: 'host-user',
    openedByUserId: 'host-user',
    joinCode: 'ABC234',
    playMode: 'solo',
    maxTeamSize: null,
    isReviewOn: true,
    snapshot,
    attachedOrganiserUserIds: new Set<string>(),
    nextEvent: null,
    isPractice: false,
    startedAt: STARTED_AT,
  });
}

function livePlayer(playerId: string): QuizshowLivePlayer {
  return {
    playerId,
    userId: `${playerId}-user`,
    screenName: 'Ana Banana',
    teamId: null,
    isCohostPlayer: false,
    isAvatarShown: false,
    avatarUrl: null,
    hasExtraTime: false,
    score: 0,
    streak: 0,
    hasUsedJoker: false,
    jokerRoundIndex: null,
    joinedAt: 2_000,
    removedAt: null,
    connectedSocketCount: 1,
    disconnectedAt: null,
    leftAt: null,
  };
}

function liveTeam(teamId: string): QuizshowLiveTeam {
  return {
    teamId,
    name: 'The Divas',
    colorKey: 'heart',
    score: 0,
    hasUsedJoker: false,
    jokerRoundIndex: null,
    createdAt: 1_500,
    isHostMade: false,
  };
}

/** An event session at its ended phase with two players, `p1` (member `user-1`, screen name Ana) and `p2` (member `user-2`, screen name Bea). */
function endedEventState(): QuizshowLiveState {
  const state = lobbyState();
  state.players.set('p1', {
    ...livePlayer('p1'),
    userId: 'user-1',
    screenName: 'Ana',
  });
  state.players.set('p2', {
    ...livePlayer('p2'),
    userId: 'user-2',
    screenName: 'Bea',
  });
  state.status = 'finished';
  state.cursor = {
    ...state.cursor,
    status: 'finished',
    phase: 'ended',
    phaseStartedAt: 120_000,
  };
  return state;
}

/** The finish of `endedEventState`: `p1` alone in first place. */
const WINNING_FINISH = {
  type: 'finish' as const,
  podium: [
    { place: 1 as const, kind: 'player' as const, entrantId: 'p1', score: 900 },
  ],
  placings: { p1: 1, p2: 2 },
  shouldCountGame: false,
};

function sessionRow(overrides: Record<string, unknown>) {
  return {
    id: SESSION_ID,
    quiz_id: 'quiz-1',
    event_id: 'event-1',
    status: 'running',
    join_code: 'ABC234',
    play_mode: 'solo',
    max_team_size: null,
    is_review_on: true,
    cursor: {
      phase: 'lobby',
      roundIndex: null,
      questionIndex: null,
      roundCount: 2,
      phaseStartedAt: null,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      phaseCounter: 0,
      wheelProgress: emptyWheelProgress(),
    },
    question_log: [],
    quiz_snapshot: SNAPSHOT,
    started_by_user_id: 'cohost-user',
    last_host_command_at: new Date(40_000),
    paused_at: null,
    guest_push_sent_at: null,
    attached_organiser_user_ids: ['cohost-user'],
    is_practice: false,
    is_join_locked: false,
    is_auto_advance_on: false,
    paired_devices: [],
    answer_key_overrides: {},
    quiz_owner_user_id: null,
    quiz_is_adults_only: false,
    event_slug: 'pride-night',
    event_title: 'Pride night',
    event_host_id: 'host-user',
    event_series_id: null,
    event_series_index: null,
    event_is_adults_only: null,
    ...overrides,
  };
}

/** A game session row: no event, so the left join reads every event column null. */
function gameSessionRow(overrides: Record<string, unknown>) {
  return sessionRow({
    quiz_id: 'game-1',
    event_id: null,
    started_by_user_id: 'owner-user',
    attached_organiser_user_ids: [],
    quiz_owner_user_id: 'owner-user',
    quiz_is_adults_only: false,
    event_slug: null,
    event_title: null,
    event_host_id: null,
    event_series_id: null,
    event_series_index: null,
    event_is_adults_only: null,
    ...overrides,
  });
}

const ADULTS_SNAPSHOT: QuizshowSessionSnapshot = {
  ...SNAPSHOT,
  rounds: [{ ...QUIZ_ROUND, contentLabel: 'adults' }, LIE_ROUND],
};

function playerRow(overrides: Record<string, unknown>) {
  return {
    user_id: 'some-user',
    is_cohost_player: false,
    team_id: null,
    screen_name: 'Player',
    is_avatar_shown: false,
    has_extra_time: false,
    score: 0,
    streak: 0,
    has_used_joker: false,
    joker_round_index: null,
    removed_at: null,
    left_at: null,
    joined_at: new Date(5_000),
    profile_avatar_url: null,
    profile_photo_visible: true,
    ...overrides,
  };
}

function answerRow(overrides: Record<string, unknown>) {
  return {
    received_at: new Date(12_000),
    elapsed_ms: null,
    is_correct: null,
    points_awarded: 0,
    vote_option_id: null,
    hidden_at: null,
    ...overrides,
  };
}

/** Answers each load query by the table it reads. */
function loadResponder(rows: {
  session: unknown[];
  players?: unknown[];
  teams?: unknown[];
  nextEvents?: unknown[];
  answers?: unknown[];
  votes?: unknown[];
  helperNames?: unknown[];
  giving?: unknown[];
}): Responder {
  return (sql) => {
    if (sql.includes('FROM "quizshow_sessions" "session"')) return rows.session;
    if (sql.includes('FROM "quizshow_players" "player"')) {
      return rows.players ?? [];
    }
    if (sql.includes('FROM "quizshow_teams" "team"')) return rows.teams ?? [];
    if (sql.includes('FROM "events" "next_event"')) {
      return rows.nextEvents ?? [];
    }
    if (sql.includes('FROM "quizshow_answers" "answer"')) {
      return rows.answers ?? [];
    }
    if (sql.includes('FROM "quizshow_votes" "vote"')) return rows.votes ?? [];
    if (sql.includes('FROM "profiles" "profile"')) {
      return rows.helperNames ?? [];
    }
    if (sql.includes('FROM "events" "event"')) return rows.giving ?? [];
    return [];
  };
}

const RANDOM: QuizshowRandom = {
  uuid: () => 'option-truth',
  integerBelow: () => 1,
};

describe('QuizshowPersistenceService', () => {
  let loggerErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('pauses running sessions on boot with restart recovery only in question phases', async () => {
    const { service, recordedQueries } = buildService(() => [
      { id: 'session-1' },
      { id: 'session-2' },
    ]);
    const now = new Date('2026-10-19T21:00:00.000Z');

    const pausedCount = await service.recoverRunningSessionsAfterRestart(now);

    expect(pausedCount).toBe(2);
    expect(recordedQueries).toHaveLength(1);
    const [recovery] = recordedQueries;
    expect(recovery?.params).toEqual([
      now,
      ['read', 'open', 'write', 'review', 'vote'],
    ]);
    expect(QUIZSHOW_RESTART_REPLAY_PHASES).toEqual([
      'read',
      'open',
      'write',
      'review',
      'vote',
    ]);
    const sql = recovery?.sql ?? '';
    expect(sql).toContain('WITH "recovered" AS (');
    expect(sql).toContain(`SET "status" = 'paused'`);
    expect(sql).toContain('"paused_at" = $1');
    expect(sql).toContain(`WHERE "status" = 'running'`);
    expect(sql).toContain('RETURNING "id"');
    expect(sql).toContain(
      `'isRestartRecovery', ("cursor" ->> 'phase') = ANY($2::text[])`,
    );
    for (const clearedField of [
      'deadline',
      'extraTimeDeadline',
      'pausedRemainingMs',
      'pausedExtraTimeRemainingMs',
      'talkStartsAt',
      'autoAdvanceAt',
    ]) {
      expect(sql).toContain(`'${clearedField}', NULL`);
    }
    expect(sql).not.toContain('last_host_command_at');
  });

  it('rebuilds players, teams, scores and the current question from the database', async () => {
    const { service, recordedQueries } = buildService(
      loadResponder({
        session: [
          sessionRow({
            play_mode: 'teams',
            max_team_size: 4,
            cursor: {
              phase: 'scores',
              roundIndex: 0,
              questionIndex: 0,
              roundCount: 2,
              phaseStartedAt: 31_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 7,
            },
            question_log: [logEntry({ questionId: 'question-choice' })],
            event_series_id: 'series-1',
            event_series_index: 2,
          }),
        ],
        players: [
          playerRow({
            id: 'player-ana',
            user_id: 'ana-user',
            team_id: 'team-red',
            screen_name: 'Ana',
            is_avatar_shown: true,
            score: 1100,
            streak: 1,
            joined_at: new Date(5_000),
            profile_avatar_url: 'https://images.example.com/ana.png',
            profile_photo_visible: true,
          }),
          playerRow({
            id: 'player-bea',
            user_id: 'bea-user',
            team_id: 'team-red',
            screen_name: 'Bea',
            joined_at: new Date(6_000),
            profile_avatar_url: 'https://images.example.com/bea.png',
            profile_photo_visible: false,
          }),
          playerRow({
            id: 'player-caz',
            user_id: 'caz-user',
            team_id: 'team-blue',
            screen_name: 'Caz',
            joined_at: new Date(20_000),
          }),
          playerRow({
            id: 'player-dee',
            user_id: 'dee-user',
            team_id: 'team-blue',
            screen_name: 'Dee',
            joined_at: new Date(4_000),
            removed_at: new Date(8_000),
          }),
        ],
        teams: [
          {
            id: 'team-red',
            name: 'Red',
            color_key: 'heart',
            score: 550,
            has_used_joker: false,
            joker_round_index: null,
            created_at: new Date(3_000),
            is_host_made: false,
          },
          {
            id: 'team-blue',
            name: 'Blue',
            color_key: 'moon',
            score: 0,
            has_used_joker: true,
            joker_round_index: 1,
            created_at: new Date(3_500),
            is_host_made: false,
          },
        ],
        nextEvents: [
          {
            slug: 'pride-night-4',
            title: 'Pride night',
            start_at: new Date('2026-10-26T20:00:00.000Z'),
          },
        ],
        answers: [
          answerRow({
            id: 'answer-ana',
            player_id: 'player-ana',
            question_id: 'question-choice',
            payload: { type: 'multiple_choice', optionIndex: 0 },
            elapsed_ms: 1_200,
            is_correct: true,
            points_awarded: 1_100,
          }),
          answerRow({
            id: 'answer-bea',
            player_id: 'player-bea',
            question_id: 'question-choice',
            payload: { type: 'multiple_choice', optionIndex: 1 },
            elapsed_ms: 3_000,
            is_correct: false,
            points_awarded: 0,
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state).not.toBeNull();
    if (state === null) return;
    expect(state.eventSlug).toBe('pride-night');
    expect(state.eventTitle).toBe('Pride night');
    expect(state.hostUserId).toBe('host-user');
    expect(state.openedByUserId).toBe('cohost-user');
    expect(state.snapshot).toEqual(SNAPSHOT);
    expect(state.phaseCounter).toBe(7);
    // The stored cursor predates the wheel: the load recomputes the round
    // count and the other derived fields from the in-order progress.
    expect(state.cursor).toEqual({
      phaseId: '7',
      status: 'running',
      phase: 'scores',
      roundIndex: 0,
      questionIndex: 0,
      roundCount: 3,
      phaseStartedAt: 31_000,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      roundNumber: 1,
      upNext: null,
      canSpinForNextRound: false,
      talkStartsAt: null,
      autoAdvanceAt: null,
      podiumRevealedCount: null,
    });
    expect(state.wheelProgress).toEqual({
      ...emptyWheelProgress(),
      playedRoundIndexes: [0],
    });
    expect(state.lastHostCommandAt).toBe(40_000);
    expect(state.attachedOrganiserUserIds).toEqual(new Set(['cohost-user']));
    expect(state.isScreenMuted).toBe(false);

    expect([...state.players.keys()]).toEqual([
      'player-ana',
      'player-bea',
      'player-caz',
      'player-dee',
    ]);
    expect(state.players.get('player-ana')).toEqual(
      expect.objectContaining({
        teamId: 'team-red',
        isAvatarShown: true,
        avatarUrl: 'https://images.example.com/ana.png',
        score: 1100,
        streak: 1,
        joinedAt: 5_000,
        removedAt: null,
        connectedSocketCount: 0,
      }),
    );
    expect(state.players.get('player-bea')?.avatarUrl).toBeNull();
    expect(state.players.get('player-dee')?.removedAt).toBe(8_000);
    expect(state.teams.get('team-blue')).toEqual({
      teamId: 'team-blue',
      name: 'Blue',
      colorKey: 'moon',
      score: 0,
      hasUsedJoker: true,
      jokerRoundIndex: 1,
      createdAt: 3_500,
      isHostMade: false,
    });

    expect(state.scoresAtLastFrame).toEqual(
      new Map([
        ['team-red', 550],
        ['team-blue', 0],
      ]),
    );
    expect(state.lastScoresFrame?.scope).toBe('question');
    expect(state.hasScoredQuestion).toBe(true);
    expect(state.nextEvent).toEqual({
      slug: 'pride-night-4',
      title: 'Pride night',
      startAt: '2026-10-26T20:00:00.000Z',
    });
    const nextEventQuery = recordedQueries.find((query) =>
      query.sql.includes('FROM "events" "next_event"'),
    );
    expect(nextEventQuery?.sql).toContain(
      `"next_event"."status" = 'published'`,
    );
    expect(nextEventQuery?.sql).toContain(
      'ORDER BY "next_event"."series_index" ASC',
    );
    expect(nextEventQuery?.params).toEqual(['series-1', 2]);

    const current = state.current;
    expect(current).not.toBeNull();
    if (current === null) return;
    expect(current.questionId).toBe('question-choice');
    expect(current.openedAt).toBe(10_000);
    expect(current.isScored).toBe(true);
    expect(current.eligiblePlayerIds).toEqual(
      new Set(['player-ana', 'player-bea']),
    );
    expect(current.pointsByPlayer).toEqual(
      new Map([
        ['player-ana', 1100],
        ['player-bea', 0],
      ]),
    );
    expect(current.teamPoints.get('team-red')).toBe(550);
    expect(current.answers.get('player-ana')?.streakBonus).toBe(100);
    expect(current.answers.get('player-bea')?.streakBonus).toBe(0);
    expect(current.answers.get('player-ana')).toEqual(
      expect.objectContaining({
        answerId: 'answer-ana',
        phaseId: '5',
        receivedAt: 12_000,
        elapsedMs: 1_200,
        isCorrect: true,
        pointsAwarded: 1_100,
      }),
    );
    expect(current.voteOptions).toBeNull();

    const emptyLoad = buildService(loadResponder({ session: [] }));
    await expect(
      emptyLoad.service.loadLiveState(SESSION_ID, RANDOM),
    ).resolves.toBeNull();
    expect(emptyLoad.recordedQueries[0]?.sql).toContain(
      `"session"."status" IN ('lobby', 'running', 'paused')`,
    );
  });

  it('mints a truth option for Lie Detector votes on reload', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: {
              phase: 'reveal',
              roundIndex: 1,
              questionIndex: 0,
              roundCount: 2,
              phaseStartedAt: 50_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 12,
            },
            question_log: [
              logEntry({
                questionId: 'question-lie',
                roundIndex: 1,
                questionIndex: 0,
                roundKind: 'lie_detector',
                type: 'prompt',
                eligibleCount: 3,
              }),
            ],
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', joined_at: new Date(5_000) }),
          playerRow({ id: 'player-bea', joined_at: new Date(5_100) }),
          playerRow({
            id: 'player-caz',
            joined_at: new Date(5_200),
            has_used_joker: true,
            joker_round_index: 1,
          }),
        ],
        answers: [
          answerRow({
            id: 'answer-ana',
            player_id: 'player-ana',
            question_id: 'question-lie',
            payload: { type: 'prompt', text: 'Madonna' },
            points_awarded: 0,
            vote_option_id: 'option-ana',
          }),
          answerRow({
            id: 'answer-bea',
            player_id: 'player-bea',
            question_id: 'question-lie',
            payload: { type: 'prompt', text: 'Kylie' },
            points_awarded: 500,
            vote_option_id: 'option-bea',
          }),
        ],
        votes: [
          {
            voter_player_id: 'player-caz',
            question_id: 'question-lie',
            answer_id: null,
            created_at: new Date(45_000),
          },
          {
            voter_player_id: 'player-ana',
            question_id: 'question-lie',
            answer_id: 'answer-bea',
            created_at: new Date(45_100),
          },
          {
            voter_player_id: 'player-bea',
            question_id: 'question-lie',
            answer_id: null,
            created_at: new Date(45_200),
          },
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);
    const current = state?.current ?? null;

    expect(current).not.toBeNull();
    if (current === null) return;
    expect(current.voteOptions).toEqual([
      {
        optionId: 'option-ana',
        answerId: 'answer-ana',
        authorPlayerId: 'player-ana',
        text: 'Madonna',
        isTruth: false,
      },
      {
        optionId: 'option-truth',
        answerId: null,
        authorPlayerId: null,
        text: 'Cher',
        isTruth: true,
      },
      {
        optionId: 'option-bea',
        answerId: 'answer-bea',
        authorPlayerId: 'player-bea',
        text: 'Kylie',
        isTruth: false,
      },
    ]);
    expect(current.votes.get('player-caz')).toEqual({
      voterPlayerId: 'player-caz',
      questionId: 'question-lie',
      optionId: 'option-truth',
      answerId: null,
      createdAt: 45_000,
    });
    expect(current.votes.get('player-bea')?.optionId).toBe('option-truth');
    expect(current.votes.get('player-ana')?.optionId).toBe('option-bea');
    expect(current.eligiblePlayerIds).toEqual(
      new Set(['player-ana', 'player-bea', 'player-caz']),
    );
    // Ana fooled nobody; Bea fooled Ana (500) and found the truth (1000);
    // Caz found the truth under her joker (2 x 1000).
    expect(current.pointsByPlayer).toEqual(
      new Map([
        ['player-ana', 0],
        ['player-bea', 1500],
        ['player-caz', 2000],
      ]),
    );
    expect(current.favouriteOptionId).toBeNull();
    // write (9), review (10), vote (11), reveal (12).
    expect(current.answers.get('player-ana')?.phaseId).toBe('9');
  });

  it('applies writes of one session in order and keeps going after a failure', async () => {
    const gate = createGate();
    const { service, recordedQueries } = buildService((sql) => {
      if (sql.includes('INSERT INTO "quizshow_players"')) {
        return gate.promise.then(() => []);
      }
      if (sql.includes('INSERT INTO "quizshow_teams"')) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' });
      }
      return [];
    });
    const state = lobbyState();

    service.enqueue(state, {
      type: 'insert_player',
      player: livePlayer('player-ana'),
    });
    service.enqueue(state, { type: 'insert_team', team: liveTeam('team-1') });
    service.enqueue(state, { type: 'checkpoint' });
    await settle();

    expect(recordedQueries).toHaveLength(1);
    expect(recordedQueries[0]?.sql).toContain('INSERT INTO "quizshow_players"');

    gate.release();
    await service.flush(SESSION_ID);

    expect(
      recordedQueries.map((query) => query.sql.split('(')[0]?.trim()),
    ).toEqual([
      'INSERT INTO "quizshow_players"',
      'INSERT INTO "quizshow_teams"',
      expect.stringContaining('UPDATE "quizshow_sessions"'),
    ]);
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      'Pulse Live write insert_team failed for session session-1 (23505)',
    );
  });

  it('logs a failed write with its type and code and without the error text', async () => {
    const leakingMessage =
      'Key (session_id, lower(name))=(session-1, the divas) already exists, screen name Ana Banana';
    const { service } = buildService((sql) => {
      if (sql.includes('INSERT INTO "quizshow_players"')) {
        throw Object.assign(new Error(leakingMessage), {
          driverError: { code: '23505', detail: leakingMessage },
        });
      }
      if (sql.includes('INSERT INTO "quizshow_answers"')) {
        throw new TypeError(leakingMessage);
      }
      return [];
    });
    const state = lobbyState();

    service.enqueue(state, {
      type: 'insert_player',
      player: livePlayer('player-ana'),
    });
    service.enqueue(state, {
      type: 'insert_answer',
      answer: {
        answerId: 'answer-1',
        playerId: 'player-ana',
        questionId: 'question-lie',
        phaseId: '3',
        payload: { type: 'prompt', text: 'Ana Banana' },
        receivedAt: 12_000,
        elapsedMs: null,
        isCorrect: null,
        correctPositions: null,
        pointsAwarded: 0,
        streakBonus: 0,
        voteOptionId: null,
        hiddenAt: null,
      },
    });
    await service.flush(SESSION_ID);

    expect(loggerErrorSpy.mock.calls).toEqual([
      ['Pulse Live write insert_player failed for session session-1 (23505)'],
      [
        'Pulse Live write insert_answer+insert_vote failed for session session-1 (TypeError) with 1 answers and 0 votes in 1 batches',
      ],
    ]);
    const loggedText = JSON.stringify(loggerErrorSpy.mock.calls);
    expect(loggedText).not.toContain('Ana Banana');
    expect(loggedText).not.toContain('the divas');
  });

  it('captures the cursor at enqueue time for a checkpoint', async () => {
    const gate = createGate();
    const { service, recordedQueries } = buildService((sql) => {
      if (sql.includes('INSERT INTO "quizshow_players"')) {
        return gate.promise.then(() => []);
      }
      return [];
    });
    const state = lobbyState();

    service.enqueue(state, {
      type: 'insert_player',
      player: livePlayer('player-ana'),
    });
    service.enqueue(state, { type: 'checkpoint' });
    state.status = 'paused';
    state.cursor = { ...state.cursor, phase: 'round_intro', roundIndex: 0 };
    state.phaseCounter = 4;
    state.pausedAt = 90_000;
    state.lastHostCommandAt = 90_000;
    state.questionLog.push(logEntry({ questionId: 'question-choice' }));
    gate.release();
    await service.flush(SESSION_ID);

    const checkpoint = recordedQueries.find((query) =>
      query.sql.includes('UPDATE "quizshow_sessions"'),
    );
    expect(checkpoint?.sql).toContain(
      `AND "status" IN ('lobby', 'running', 'paused')`,
    );
    const [
      sessionId,
      status,
      cursorJson,
      questionLogJson,
      pausedAt,
      lastHostCommandAt,
    ] = checkpoint?.params ?? [];
    expect(sessionId).toBe(SESSION_ID);
    expect(status).toBe('lobby');
    expect(JSON.parse(String(cursorJson))).toEqual({
      phase: 'lobby',
      roundIndex: null,
      questionIndex: null,
      roundCount: 3,
      phaseStartedAt: null,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      talkStartsAt: null,
      autoAdvanceAt: null,
      podiumRevealedCount: null,
      phaseCounter: 0,
      wheelProgress: emptyWheelProgress(),
    });
    expect(JSON.parse(String(questionLogJson))).toEqual([]);
    expect(pausedAt).toBeNull();
    expect(lastHostCommandAt).toEqual(new Date(STARTED_AT));
  });

  it('writes the results and the recap in one transaction', async () => {
    const endedAt = 120_000;
    jest.spyOn(Date, 'now').mockReturnValue(999_999);
    const { service, recordedQueries, dataSource } = buildService((sql) => {
      if (sql.includes('WITH "finished" AS (')) return [{ id: SESSION_ID }];
      if (sql.includes('GROUP BY "answer"."question_id"')) {
        return [
          {
            question_id: 'question-choice',
            answer_count: 3,
            correct_count: 2,
            average_elapsed_ms: 1500.4,
          },
          {
            question_id: 'question-order',
            answer_count: 1,
            correct_count: 0,
            average_elapsed_ms: 900,
          },
          {
            question_id: 'question-lie',
            answer_count: 3,
            correct_count: 0,
            average_elapsed_ms: null,
          },
        ];
      }
      return [];
    });
    const state = lobbyState();
    state.status = 'finished';
    state.phaseCounter = 20;
    state.cursor = {
      ...state.cursor,
      phaseId: '20',
      status: 'finished',
      phase: 'ended',
      phaseStartedAt: endedAt,
    };
    state.questionLog.push(
      logEntry({ questionId: 'question-choice', eligibleCount: 4 }),
      logEntry({
        questionId: 'question-order',
        questionIndex: 1,
        type: 'order',
        eligibleCount: 3,
        revealedAt: null,
        wasSkipped: true,
      }),
      logEntry({
        questionId: 'question-lie',
        roundIndex: 1,
        roundKind: 'lie_detector',
        type: 'prompt',
        eligibleCount: 3,
      }),
    );
    const podium = [
      {
        place: 1 as const,
        kind: 'player' as const,
        entrantId: 'player-ana',
        score: 2_100,
      },
    ];

    service.enqueue(state, {
      type: 'finish',
      podium,
      placings: { 'player-ana': 1, 'player-bea': 2 },
      shouldCountGame: false,
    });
    await service.flush(SESSION_ID);

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(recordedQueries).toHaveLength(3);
    expect(
      recordedQueries.every((query) => query.transactionNumber === 1),
    ).toBe(true);
    const [finishUpdate, aggregate, resultsInsert] = recordedQueries;
    expect(finishUpdate?.sql).toContain(`SET "status" = 'finished'`);
    expect(finishUpdate?.params[0]).toBe(SESSION_ID);
    expect(finishUpdate?.params[1]).toEqual(new Date(endedAt));
    expect(JSON.parse(String(finishUpdate?.params[2]))).toEqual(
      expect.objectContaining({ phase: 'ended', phaseCounter: 20 }),
    );
    expect(JSON.parse(String(finishUpdate?.params[3]))).toHaveLength(3);
    expect(aggregate?.sql).toContain('FROM "quizshow_answers" "answer"');
    expect(resultsInsert?.sql).toContain('INSERT INTO "quizshow_results"');
    expect(resultsInsert?.params[0]).toBe(SESSION_ID);
    expect(JSON.parse(String(resultsInsert?.params[1]))).toEqual(podium);
    expect(JSON.parse(String(resultsInsert?.params[2]))).toEqual({
      'player-ana': 1,
      'player-bea': 2,
    });
    expect(JSON.parse(String(resultsInsert?.params[3]))).toEqual({
      questionsPlayed: 2,
      answersGiven: 7,
      questions: [
        {
          roundIndex: 0,
          questionIndex: 0,
          roundKind: 'quiz',
          type: 'multiple_choice',
          prompt: { en: 'Who sang Believe?', pt: 'Quem cantou Believe?' },
          answerCount: 3,
          percentCorrect: Math.round((100 * 2) / 4),
          averageAnswerMs: 1500,
          wasSkipped: false,
          isWarmUp: false,
          wasCorrected: false,
        },
        {
          roundIndex: 0,
          questionIndex: 1,
          roundKind: 'quiz',
          type: 'order',
          prompt: { en: 'Order the decades', pt: 'Ordena as décadas' },
          answerCount: 1,
          percentCorrect: null,
          averageAnswerMs: null,
          wasSkipped: true,
          isWarmUp: false,
          wasCorrected: false,
        },
        {
          roundIndex: 1,
          questionIndex: 0,
          roundKind: 'lie_detector',
          type: 'prompt',
          prompt: {
            en: 'Who is the goddess of pop?',
            pt: 'Quem é a deusa da pop?',
          },
          answerCount: 3,
          percentCorrect: null,
          averageAnswerMs: null,
          wasSkipped: false,
          isWarmUp: false,
          wasCorrected: false,
        },
      ],
    });
    expect(finishUpdate?.sql).toContain(`"answer_key_overrides" = '{}'::jsonb`);
  });

  it('deletes kept results and every row that names a player', async () => {
    const { service } = buildService();
    const managerQueries: RecordedQuery[] = [];
    const manager = {
      query: jest.fn((sql: string, params: unknown[]) => {
        managerQueries.push({ sql, params, transactionNumber: null });
        return Promise.resolve([]);
      }),
    };

    await service.deleteKeptResults(
      manager as unknown as EntityManager,
      SESSION_ID,
    );

    expect(managerQueries.map((query) => query.sql)).toEqual([
      'DELETE FROM "quizshow_votes" WHERE "session_id" = $1',
      'DELETE FROM "quizshow_answers" WHERE "session_id" = $1',
      'DELETE FROM "quizshow_players" WHERE "session_id" = $1',
      'DELETE FROM "quizshow_teams" WHERE "session_id" = $1',
      'DELETE FROM "quizshow_results" WHERE "session_id" = $1',
      'UPDATE "quizshow_sessions" SET "results_kept" = false WHERE "id" = $1',
    ]);
    for (const query of managerQueries) {
      expect(query.params).toEqual([SESSION_ID]);
    }
  });

  it('rebuilds the host favourite of a Caption This question from the stored points', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: {
              phase: 'reveal',
              roundIndex: 2,
              questionIndex: 0,
              roundCount: 3,
              phaseStartedAt: 60_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 15,
            },
            question_log: [
              logEntry({
                questionId: 'question-caption',
                roundIndex: 2,
                questionIndex: 0,
                roundKind: 'caption_this',
                type: 'prompt',
                eligibleCount: 3,
              }),
            ],
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', joined_at: new Date(5_000) }),
          playerRow({
            id: 'player-bea',
            joined_at: new Date(5_100),
            has_used_joker: true,
            joker_round_index: 2,
          }),
          playerRow({ id: 'player-caz', joined_at: new Date(5_200) }),
        ],
        answers: [
          answerRow({
            id: 'answer-ana',
            player_id: 'player-ana',
            question_id: 'question-caption',
            payload: { type: 'prompt', text: 'Serving looks' },
            points_awarded: 500,
            vote_option_id: 'option-ana',
          }),
          answerRow({
            id: 'answer-bea',
            player_id: 'player-bea',
            question_id: 'question-caption',
            payload: { type: 'prompt', text: 'Mother has arrived' },
            points_awarded: 1500,
            vote_option_id: 'option-bea',
          }),
        ],
        votes: [
          {
            voter_player_id: 'player-caz',
            question_id: 'question-caption',
            answer_id: 'answer-ana',
            created_at: new Date(55_000),
          },
          {
            voter_player_id: 'player-bea',
            question_id: 'question-caption',
            answer_id: 'answer-ana',
            created_at: new Date(55_100),
          },
          {
            voter_player_id: 'player-ana',
            question_id: 'question-caption',
            answer_id: 'answer-bea',
            created_at: new Date(55_200),
          },
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);
    const current = state?.current ?? null;

    expect(current).not.toBeNull();
    if (current === null) return;
    // Bea: (250 for one vote + 500 favourite) x 2 under her joker = 1500.
    // Ana: 250 for each of two votes = 500, no favourite.
    expect(current.favouriteOptionId).toBe('option-bea');
    expect(current.pointsByPlayer).toEqual(
      new Map([
        ['player-ana', 500],
        ['player-bea', 1500],
        ['player-caz', 0],
      ]),
    );
    expect(current.voteOptions?.some((option) => option.isTruth)).toBe(false);
  });

  it('marks a session paused in a question phase for a replay on reload', async () => {
    const pausedCursor = {
      phase: 'open',
      roundIndex: 0,
      questionIndex: 0,
      roundCount: 3,
      phaseStartedAt: 20_000,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: 9_000,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      phaseCounter: 4,
    };
    const pausedInOpen = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'paused',
            paused_at: new Date(25_000),
            cursor: pausedCursor,
          }),
        ],
      }),
    );
    const pausedInLeaderboard = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'paused',
            paused_at: new Date(25_000),
            cursor: {
              ...pausedCursor,
              phase: 'leaderboard',
              questionIndex: null,
              pausedRemainingMs: null,
            },
          }),
        ],
      }),
    );

    const openState = await pausedInOpen.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );
    const leaderboardState = await pausedInLeaderboard.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    expect(openState?.cursor.isRestartRecovery).toBe(true);
    expect(openState?.cursor.status).toBe('paused');
    expect(openState?.pausedAt).toBe(25_000);
    expect(openState?.current).toBeNull();
    expect(leaderboardState?.cursor.isRestartRecovery).toBe(false);
  });

  it('skips the closing checkpoint so the abandon write sets ended_at', async () => {
    const { service, recordedQueries } = buildService();
    const state = lobbyState();
    state.status = 'abandoned';
    state.phaseCounter = 1;
    state.cursor = {
      ...state.cursor,
      phaseId: '1',
      status: 'abandoned',
      phase: 'ended',
      phaseStartedAt: 70_000,
    };
    jest.spyOn(Date, 'now').mockReturnValue(999_999);

    service.enqueue(state, { type: 'checkpoint' });
    service.enqueue(state, { type: 'abandon' });
    await service.flush(SESSION_ID);

    expect(recordedQueries).toHaveLength(1);
    const [abandonWrite] = recordedQueries;
    expect(abandonWrite?.sql).toContain(`SET "status" = 'abandoned'`);
    expect(abandonWrite?.sql).toContain('"paused_at" = NULL');
    expect(abandonWrite?.sql).toContain('"question_log" = $4::jsonb');
    expect(abandonWrite?.params[0]).toBe(SESSION_ID);
    expect(abandonWrite?.params[1]).toEqual(new Date(70_000));
    expect(JSON.parse(String(abandonWrite?.params[2]))).toEqual(
      expect.objectContaining({ phase: 'ended', phaseCounter: 1 }),
    );
    expect(JSON.parse(String(abandonWrite?.params[3]))).toEqual([]);
  });

  it('writes no results row when the session is no longer open', async () => {
    const { service, recordedQueries } = buildService(() => []);
    const state = lobbyState();
    state.status = 'finished';
    state.cursor = {
      ...state.cursor,
      status: 'finished',
      phase: 'ended',
      phaseStartedAt: 80_000,
    };

    service.enqueue(state, {
      type: 'finish',
      podium: [],
      placings: {},
      shouldCountGame: false,
    });
    await service.flush(SESSION_ID);

    expect(recordedQueries).toHaveLength(1);
    expect(recordedQueries[0]?.sql).toContain('WITH "finished" AS (');
    expect(
      recordedQueries.some((query) =>
        query.sql.includes('INSERT INTO "quizshow_results"'),
      ),
    ).toBe(false);
  });

  it('stamps the event game number and emits the winners after the commit', async () => {
    const { service, eventEmitter, recordedQueries } = buildService((sql) =>
      sql.includes('WITH "finished"')
        ? [{ id: SESSION_ID, event_game_number: 2 }]
        : [],
    );
    let queryCountAtEmit = 0;
    eventEmitter.emit.mockImplementation(() => {
      queryCountAtEmit = recordedQueries.length;
      return true;
    });

    service.enqueue(endedEventState(), WINNING_FINISH);
    await service.flush(SESSION_ID);

    const [finishUpdate] = recordedQueries;
    expect(finishUpdate?.sql).toContain(
      '"event_game_number" = CASE WHEN $5::boolean THEN',
    );
    expect(finishUpdate?.sql).toContain('RETURNING "id", "event_game_number"');
    expect(finishUpdate?.sql).toContain(
      'SELECT "id", "event_game_number" FROM "finished"',
    );
    expect(finishUpdate?.params[4]).toBe(true);
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(eventEmitter.emit).toHaveBeenCalledWith(QUIZ_EVENT_GAME_FINISHED, {
      sessionId: SESSION_ID,
      eventId: 'event-1',
      gameNumber: 2,
      finishedAt: new Date(120_000),
      eventTitle: 'Pride night',
      isAdultsOnly: false,
      winners: [{ userId: 'user-1', screenName: 'Ana', teamName: null }],
    });
    // The finish update, the answer aggregate and the results insert all ran first.
    expect(queryCountAtEmit).toBe(3);
  });

  it('numbers from the highest game number of the event whatever results remain', async () => {
    const { service, recordedQueries } = buildService();

    service.enqueue(endedEventState(), WINNING_FINISH);
    await service.flush(SESSION_ID);

    const [finishUpdate] = recordedQueries;
    expect(finishUpdate?.sql).toContain(
      'SELECT COALESCE(MAX("other"."event_game_number"), 0) + 1 FROM "quizshow_sessions" "other" WHERE "other"."event_id" = "quizshow_sessions"."event_id"',
    );
    expect(finishUpdate?.sql).toContain('ELSE NULL END');
    expect(finishUpdate?.sql).not.toContain('quizshow_results');
  });

  it('numbers nothing for a game one member played unless the host counts it', async () => {
    const { service, eventEmitter, recordedQueries } = buildService((sql) =>
      sql.includes('WITH "finished"')
        ? [{ id: SESSION_ID, event_game_number: null }]
        : [],
    );
    const soloRunState = endedEventState();
    soloRunState.players.delete('p2');

    service.enqueue(soloRunState, { ...WINNING_FINISH, placings: { p1: 1 } });
    await service.flush(SESSION_ID);

    expect(recordedQueries[0]?.params[4]).toBe(false);
    expect(eventEmitter.emit).not.toHaveBeenCalled();

    const counted = buildService((sql) =>
      sql.includes('WITH "finished"')
        ? [{ id: SESSION_ID, event_game_number: 1 }]
        : [],
    );
    counted.service.enqueue(soloRunState, {
      ...WINNING_FINISH,
      placings: { p1: 1 },
      shouldCountGame: true,
    });
    await counted.service.flush(SESSION_ID);

    expect(counted.recordedQueries[0]?.params[4]).toBe(true);
    expect(counted.eventEmitter.emit).toHaveBeenCalledTimes(1);
  });

  it('numbers nothing when the second player is a co-host player', async () => {
    const { service, recordedQueries } = buildService();
    const cohostState = endedEventState();
    const secondPlayer = cohostState.players.get('p2');
    if (secondPlayer) secondPlayer.isCohostPlayer = true;

    service.enqueue(cohostState, WINNING_FINISH);
    await service.flush(SESSION_ID);

    expect(recordedQueries[0]?.params[4]).toBe(false);
  });

  it('emits nothing when the finish matched no open session', async () => {
    const { service, eventEmitter, recordedQueries } = buildService(() => []);

    service.enqueue(endedEventState(), WINNING_FINISH);
    await service.flush(SESSION_ID);

    expect(recordedQueries).toHaveLength(1);
    expect(recordedQueries[0]?.params[4]).toBe(true);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('emits nothing when the write fails', async () => {
    const { service, eventEmitter } = buildService((sql) => {
      if (sql.includes('WITH "finished"')) {
        return [{ id: SESSION_ID, event_game_number: 3 }];
      }
      if (sql.includes('INSERT INTO "quizshow_results"')) {
        throw Object.assign(new Error('duplicate results row'), {
          code: '23505',
        });
      }
      return [];
    });

    service.enqueue(endedEventState(), WINNING_FINISH);
    await service.flush(SESSION_ID);

    expect(eventEmitter.emit).not.toHaveBeenCalled();
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      'Pulse Live write finish failed for session session-1 (23505)',
    );
  });

  it('keeps the queue going when the emit throws', async () => {
    const { service, eventEmitter, recordedQueries } = buildService((sql) =>
      sql.includes('WITH "finished"')
        ? [{ id: SESSION_ID, event_game_number: 4 }]
        : [],
    );
    eventEmitter.emit.mockImplementation(() => {
      throw new Error('listener text that stays out of the log');
    });
    const state = endedEventState();

    service.enqueue(state, WINNING_FINISH);
    service.enqueue(state, { type: 'set_session_flags' });
    await service.flush(SESSION_ID);

    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      'Pulse Live after-commit step failed for session session-1 (Error)',
    );
    expect(recordedQueries.at(-1)?.sql).toContain('"is_join_locked" = $2');
  });

  it('abandons an unloaded session at the ended phase', async () => {
    const { service, recordedQueries } = buildService();
    const now = new Date('2026-10-19T23:00:00.000Z');

    await service.markAbandoned(SESSION_ID, now);

    expect(recordedQueries).toHaveLength(1);
    const [abandonWrite] = recordedQueries;
    expect(abandonWrite?.params).toEqual([SESSION_ID, now, now.getTime()]);
    expect(abandonWrite?.sql).toContain(`SET "status" = 'abandoned'`);
    expect(abandonWrite?.sql).toContain('"ended_at" = $2');
    expect(abandonWrite?.sql).toContain(`'phase', 'ended'`);
    expect(abandonWrite?.sql).toContain(
      `AND "status" IN ('lobby', 'running', 'paused')`,
    );
  });

  it('finds open sessions idle for two hours by their last host command', async () => {
    const { service, recordedQueries } = buildService(() => [
      { id: 'session-idle' },
    ]);
    const now = new Date('2026-10-19T23:00:00.000Z');

    const sessionIds = await service.findIdleOpenSessionIds(now);

    expect(sessionIds).toEqual(['session-idle']);
    expect(recordedQueries[0]?.params).toEqual([
      new Date(now.getTime() - 7_200_000),
    ]);
    expect(recordedQueries[0]?.sql).toContain(
      '"session"."last_host_command_at" <= $1',
    );
    expect(recordedQueries[0]?.sql).toContain(
      `"session"."status" IN ('lobby', 'running', 'paused')`,
    );
  });

  it('finds no open sessions for an empty event list without a query', async () => {
    const { service, dataSource } = buildService();

    await expect(service.findOpenSessionIdsForEvents([])).resolves.toEqual([]);
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('rebuilds team points with a member removed before reveal', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            play_mode: 'teams',
            cursor: {
              phase: 'reveal',
              roundIndex: 0,
              questionIndex: 0,
              roundCount: 3,
              phaseStartedAt: 30_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 6,
            },
            question_log: [
              logEntry({
                questionId: 'question-choice',
                openedAt: 10_000,
                revealedAt: 30_000,
              }),
            ],
          }),
        ],
        players: [
          playerRow({
            id: 'player-x',
            team_id: 'team-red',
            score: 1100,
            streak: 1,
            joined_at: new Date(5_000),
          }),
          playerRow({
            id: 'player-y',
            team_id: 'team-red',
            joined_at: new Date(5_000),
            removed_at: new Date(20_000),
          }),
        ],
        teams: [
          {
            id: 'team-red',
            name: 'Red',
            color_key: 'heart',
            score: 550,
            has_used_joker: false,
            joker_round_index: null,
            created_at: new Date(3_000),
            is_host_made: false,
          },
        ],
        answers: [
          answerRow({
            id: 'answer-x',
            player_id: 'player-x',
            question_id: 'question-choice',
            payload: { type: 'multiple_choice', optionIndex: 0 },
            elapsed_ms: 1_200,
            is_correct: true,
            points_awarded: 1_100,
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);
    const current = state?.current ?? null;

    expect(current).not.toBeNull();
    if (current === null) return;
    // Engine: X and Y opened the question; Y was removed before the reveal,
    // so only X scores, and Y stays in the team divisor at 0: 1100 / 2.
    expect(current.eligiblePlayerIds).toEqual(
      new Set(['player-x', 'player-y']),
    );
    expect(current.pointsByPlayer).toEqual(new Map([['player-x', 1100]]));
    expect(current.teamPoints).toEqual(new Map([['team-red', 550]]));
  });

  it("infers the favourite when a removed voter's vote is dropped", async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: {
              phase: 'reveal',
              roundIndex: 2,
              questionIndex: 0,
              roundCount: 3,
              phaseStartedAt: 58_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 15,
            },
            question_log: [
              logEntry({
                questionId: 'question-caption',
                roundIndex: 2,
                questionIndex: 0,
                roundKind: 'caption_this',
                type: 'prompt',
                eligibleCount: 3,
                revealedAt: 58_000,
              }),
            ],
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', joined_at: new Date(5_000) }),
          playerRow({ id: 'player-bea', joined_at: new Date(5_100) }),
          playerRow({
            id: 'player-caz',
            joined_at: new Date(5_200),
            removed_at: new Date(57_000),
          }),
        ],
        answers: [
          answerRow({
            id: 'answer-ana',
            player_id: 'player-ana',
            question_id: 'question-caption',
            payload: { type: 'prompt', text: 'Serving looks' },
            points_awarded: 750,
            vote_option_id: 'option-ana',
          }),
          answerRow({
            id: 'answer-bea',
            player_id: 'player-bea',
            question_id: 'question-caption',
            payload: { type: 'prompt', text: 'Mother has arrived' },
            points_awarded: 250,
            vote_option_id: 'option-bea',
          }),
        ],
        votes: [
          {
            voter_player_id: 'player-caz',
            question_id: 'question-caption',
            answer_id: 'answer-ana',
            created_at: new Date(55_000),
          },
          {
            voter_player_id: 'player-bea',
            question_id: 'question-caption',
            answer_id: 'answer-ana',
            created_at: new Date(55_100),
          },
          {
            voter_player_id: 'player-ana',
            question_id: 'question-caption',
            answer_id: 'answer-bea',
            created_at: new Date(55_200),
          },
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);
    const current = state?.current ?? null;

    expect(current).not.toBeNull();
    if (current === null) return;
    // Engine: Caz was removed before the reveal, so only Bea's vote counts
    // for Ana: 250 plus the 500 favourite gives the stored 750. Counting
    // Caz's vote too would leave 250 above the vote points and no match.
    expect(current.favouriteOptionId).toBe('option-ana');
    expect(current.pointsByPlayer).toEqual(
      new Map([
        ['player-ana', 750],
        ['player-bea', 250],
      ]),
    );
    expect(current.votes.get('player-caz')?.optionId).toBe('option-ana');
  });

  it('a running row loaded in a question phase comes back paused for recovery', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(77_000);
    const runningCursor = {
      phase: 'open',
      roundIndex: 0,
      questionIndex: 0,
      roundCount: 3,
      phaseStartedAt: 20_000,
      deadline: 40_000,
      extraTimeDeadline: 50_000,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      phaseCounter: 4,
    };
    const runningInOpen = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'running',
            cursor: {
              ...runningCursor,
              talkStartsAt: 30_000,
              autoAdvanceAt: 60_000,
            },
          }),
        ],
      }),
    );
    const runningInLeaderboard = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'running',
            cursor: {
              ...runningCursor,
              phase: 'leaderboard',
              questionIndex: null,
              deadline: null,
              extraTimeDeadline: null,
            },
          }),
        ],
      }),
    );

    const openState = await runningInOpen.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );
    const leaderboardState = await runningInLeaderboard.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    expect(openState?.status).toBe('paused');
    expect(openState?.cursor).toEqual(
      expect.objectContaining({
        status: 'paused',
        phase: 'open',
        phaseId: '4',
        deadline: null,
        extraTimeDeadline: null,
        pausedRemainingMs: null,
        pausedExtraTimeRemainingMs: null,
        talkStartsAt: null,
        autoAdvanceAt: null,
        isRestartRecovery: true,
      }),
    );
    expect(openState?.pausedAt).toBe(77_000);
    expect(openState?.current).toBeNull();

    await runningInOpen.service.flush(SESSION_ID);
    const checkpoint = runningInOpen.recordedQueries.find((query) =>
      query.sql.includes('UPDATE "quizshow_sessions"'),
    );
    expect(checkpoint).toBeDefined();
    const [sessionId, status, cursorJson, , pausedAt] =
      checkpoint?.params ?? [];
    expect(sessionId).toBe(SESSION_ID);
    expect(status).toBe('paused');
    expect(JSON.parse(String(cursorJson))).toEqual(
      expect.objectContaining({
        phase: 'open',
        deadline: null,
        extraTimeDeadline: null,
        isRestartRecovery: true,
        phaseCounter: 4,
      }),
    );
    expect(pausedAt).toEqual(new Date(77_000));

    expect(leaderboardState?.status).toBe('running');
    expect(leaderboardState?.cursor.isRestartRecovery).toBe(false);
    expect(leaderboardState?.pausedAt).toBeNull();
    await runningInLeaderboard.service.flush(SESSION_ID);
    expect(
      runningInLeaderboard.recordedQueries.some((query) =>
        query.sql.includes('UPDATE "quizshow_sessions"'),
      ),
    ).toBe(false);
  });

  it("one command's writes commit together or not at all", async () => {
    const { service, dataSource, recordedQueries } = buildService((sql) => {
      if (sql.includes('UPDATE "quizshow_sessions"')) {
        throw Object.assign(new Error('could not serialize access'), {
          code: '40001',
        });
      }
      return [];
    });
    const state = lobbyState();
    state.status = 'running';

    service.enqueueBatch(state, [
      {
        type: 'save_scoring',
        questionId: 'question-choice',
        answers: [
          { answerId: 'answer-ana', isCorrect: true, pointsAwarded: 1_100 },
        ],
        players: [{ playerId: 'player-ana', score: 1_100, streak: 1 }],
        teams: [],
      },
      {
        type: 'set_answer_hidden',
        answerId: 'answer-ana',
        hiddenAt: 30_000,
        hiddenByUserId: 'host-user',
      },
      { type: 'checkpoint' },
    ]);
    await service.flush(SESSION_ID);

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(dataSource.query).not.toHaveBeenCalled();
    expect(
      recordedQueries.map((query) => query.sql.split('SET')[0]?.trim()),
    ).toEqual([
      'UPDATE "quizshow_answers" "answer"',
      'UPDATE "quizshow_players" "player"',
      'UPDATE "quizshow_answers"',
      'UPDATE "quizshow_sessions"',
    ]);
    expect(
      recordedQueries.every((query) => query.transactionNumber === 1),
    ).toBe(true);
    // The failure leaves the transaction callback, so Postgres rolls the
    // scoring and the hide back with the checkpoint.
    const transactionResult = dataSource.transaction.mock.results[0]
      ?.value as Promise<unknown>;
    await expect(transactionResult).rejects.toMatchObject({ code: '40001' });
    expect(loggerErrorSpy.mock.calls).toEqual([
      [
        'Pulse Live write save_scoring+set_answer_hidden+checkpoint failed for session session-1 (40001)',
      ],
    ]);

    service.enqueueBatch(state, [
      { type: 'insert_team', team: liveTeam('team-1') },
    ]);
    await service.flush(SESSION_ID);
    expect(dataSource.query).toHaveBeenCalledTimes(1);
    expect(recordedQueries[recordedQueries.length - 1]).toEqual(
      expect.objectContaining({ transactionNumber: null }),
    );
  });

  it('shutdown flush waits for every session queue', async () => {
    const gate = createGate();
    const { service, recordedQueries } = buildService((sql) => {
      if (sql.includes('INSERT INTO "quizshow_players"')) {
        return gate.promise.then(() => []);
      }
      return [];
    });
    const firstState = lobbyState();
    const secondState = lobbyState();
    secondState.sessionId = 'session-2';
    let isFlushed = false;

    service.enqueue(firstState, {
      type: 'insert_player',
      player: livePlayer('player-ana'),
    });
    service.enqueue(secondState, { type: 'checkpoint' });
    const flushing = service.flushAll().then(() => {
      isFlushed = true;
    });
    await settle();
    expect(isFlushed).toBe(false);

    gate.release();
    await flushing;
    expect(isFlushed).toBe(true);
    expect(recordedQueries).toHaveLength(2);
  });

  it('the recap skips a question that never reached reveal', () => {
    const recap = buildQuizshowRecap(
      [
        {
          entry: logEntry({ questionId: 'question-choice', eligibleCount: 2 }),
          prompt: { en: 'Who sang Believe?', pt: 'Quem cantou Believe?' },
          isWarmUp: false,
          wasCorrected: false,
        },
        {
          entry: logEntry({
            questionId: 'question-order',
            questionIndex: 1,
            type: 'order',
            eligibleCount: 2,
            revealedAt: null,
            wasSkipped: false,
          }),
          prompt: { en: 'Order the decades', pt: 'Ordena as décadas' },
          isWarmUp: false,
          wasCorrected: false,
        },
      ],
      [
        {
          question_id: 'question-choice',
          answer_count: 2,
          correct_count: 1,
          average_elapsed_ms: 1_000,
        },
        {
          question_id: 'question-order',
          answer_count: 1,
          correct_count: 0,
          average_elapsed_ms: 800,
        },
      ],
    );

    expect(recap.questionsPlayed).toBe(1);
    expect(recap.answersGiven).toBe(3);
    expect(recap.questions[0]).toEqual(
      expect.objectContaining({
        percentCorrect: 50,
        averageAnswerMs: 1_000,
        wasSkipped: false,
      }),
    );
    expect(recap.questions[1]).toEqual(
      expect.objectContaining({
        answerCount: 1,
        percentCorrect: null,
        averageAnswerMs: null,
        wasSkipped: true,
      }),
    );
  });

  it('a reload in reveal keeps the count-up base', async () => {
    const revealCursor = {
      phase: 'reveal',
      roundIndex: 0,
      questionIndex: 0,
      roundCount: 3,
      phaseStartedAt: 30_000,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      phaseCounter: 6,
    };
    const choiceAnswer = answerRow({
      id: 'answer-ana',
      player_id: 'player-ana',
      question_id: 'question-choice',
      payload: { type: 'multiple_choice', optionIndex: 0 },
      elapsed_ms: 1_200,
      is_correct: true,
      points_awarded: 1_100,
    });
    const soloLoad = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: revealCursor,
            question_log: [logEntry({ questionId: 'question-choice' })],
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', score: 2_100, streak: 1 }),
          playerRow({ id: 'player-bea', score: 500 }),
        ],
        answers: [choiceAnswer],
      }),
    );
    const teamsLoad = buildService(
      loadResponder({
        session: [
          sessionRow({
            play_mode: 'teams',
            cursor: revealCursor,
            question_log: [logEntry({ questionId: 'question-choice' })],
          }),
        ],
        players: [
          playerRow({
            id: 'player-ana',
            team_id: 'team-red',
            score: 2_100,
            streak: 1,
          }),
          playerRow({ id: 'player-bea', team_id: 'team-red', score: 500 }),
        ],
        teams: [
          {
            id: 'team-red',
            name: 'Red',
            color_key: 'heart',
            score: 1_550,
            has_used_joker: false,
            joker_round_index: null,
            created_at: new Date(3_000),
            is_host_made: false,
          },
        ],
        answers: [choiceAnswer],
      }),
    );

    const soloState = await soloLoad.service.loadLiveState(SESSION_ID, RANDOM);
    const teamsState = await teamsLoad.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    expect(soloState?.current?.pointsByPlayer.get('player-ana')).toBe(1_100);
    expect(soloState?.scoresAtLastFrame).toEqual(
      new Map([
        ['player-ana', 1_000],
        ['player-bea', 500],
      ]),
    );
    expect(soloState?.players.get('player-ana')?.score).toBe(2_100);
    // Ana's 1100 over a team of two is 550 for the team.
    expect(teamsState?.current?.teamPoints.get('team-red')).toBe(550);
    expect(teamsState?.scoresAtLastFrame).toEqual(
      new Map([['team-red', 1_000]]),
    );
    expect(teamsState?.teams.get('team-red')?.score).toBe(1_550);
  });

  it('a reload in scores keeps the count-up base', async () => {
    const scoresCursor = {
      phase: 'scores',
      roundIndex: 0,
      questionIndex: 0,
      roundCount: 3,
      phaseStartedAt: 31_000,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      phaseCounter: 7,
    };
    const choiceAnswer = answerRow({
      id: 'answer-ana',
      player_id: 'player-ana',
      question_id: 'question-choice',
      payload: { type: 'multiple_choice', optionIndex: 0 },
      elapsed_ms: 1_200,
      is_correct: true,
      points_awarded: 1_100,
    });
    const soloLoad = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: scoresCursor,
            question_log: [logEntry({ questionId: 'question-choice' })],
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', score: 2_100, streak: 1 }),
          playerRow({ id: 'player-bea', score: 500 }),
        ],
        answers: [choiceAnswer],
      }),
    );
    const teamsLoad = buildService(
      loadResponder({
        session: [
          sessionRow({
            play_mode: 'teams',
            cursor: scoresCursor,
            question_log: [logEntry({ questionId: 'question-choice' })],
          }),
        ],
        players: [
          playerRow({
            id: 'player-ana',
            team_id: 'team-red',
            score: 2_100,
            streak: 1,
          }),
          playerRow({ id: 'player-bea', team_id: 'team-red', score: 500 }),
        ],
        teams: [
          {
            id: 'team-red',
            name: 'Red',
            color_key: 'heart',
            score: 1_550,
            has_used_joker: false,
            joker_round_index: null,
            created_at: new Date(3_000),
            is_host_made: false,
          },
        ],
        answers: [choiceAnswer],
      }),
    );

    const soloState = await soloLoad.service.loadLiveState(SESSION_ID, RANDOM);
    const teamsState = await teamsLoad.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    // The scores frame on show re-sends counting up from the totals before
    // the question; the next frame starts from the totals it shows.
    expect(soloState?.lastScoresFrame).toEqual({
      phaseId: '7',
      scope: 'question',
      previousByEntrant: new Map([
        ['player-ana', 1_000],
        ['player-bea', 500],
      ]),
    });
    expect(soloState?.scoresAtLastFrame).toEqual(
      new Map([
        ['player-ana', 2_100],
        ['player-bea', 500],
      ]),
    );
    expect(teamsState?.current?.teamPoints.get('team-red')).toBe(550);
    expect(teamsState?.lastScoresFrame?.previousByEntrant).toEqual(
      new Map([['team-red', 1_000]]),
    );
    expect(teamsState?.scoresAtLastFrame).toEqual(
      new Map([['team-red', 1_550]]),
    );
  });

  it('a Lie Detector reload keeps the truth with no fakes', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: {
              phase: 'reveal',
              roundIndex: 1,
              questionIndex: 0,
              roundCount: 3,
              phaseStartedAt: 50_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 10,
            },
            question_log: [
              logEntry({
                questionId: 'question-lie',
                roundIndex: 1,
                questionIndex: 0,
                roundKind: 'lie_detector',
                type: 'prompt',
                eligibleCount: 1,
              }),
            ],
          }),
        ],
        players: [playerRow({ id: 'player-ana' })],
        answers: [],
        votes: [],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.current?.voteOptions).toEqual([
      {
        optionId: 'option-truth',
        answerId: null,
        authorPlayerId: null,
        text: 'Cher',
        isTruth: true,
      },
    ]);
    expect(state?.current?.votes.size).toBe(0);
    expect(state?.current?.pointsByPlayer).toEqual(
      new Map([['player-ana', 0]]),
    );
  });

  it('the idle check of one session queries that session id only', async () => {
    const idleService = buildService(() => [{ id: SESSION_ID }]);
    const activeService = buildService(() => []);
    const now = new Date('2026-10-19T23:00:00.000Z');

    await expect(
      idleService.service.isOpenSessionIdle(SESSION_ID, now),
    ).resolves.toBe(true);
    await expect(
      activeService.service.isOpenSessionIdle(SESSION_ID, now),
    ).resolves.toBe(false);

    expect(idleService.recordedQueries).toHaveLength(1);
    const [idleQuery] = idleService.recordedQueries;
    expect(idleQuery?.params).toEqual([
      SESSION_ID,
      new Date(now.getTime() - 7_200_000),
    ]);
    expect(idleQuery?.sql).toContain('"session"."id" = $1');
    expect(idleQuery?.sql).toContain('"session"."last_host_command_at" <= $2');
    expect(idleQuery?.sql).toContain(
      `"session"."status" IN ('lobby', 'running', 'paused')`,
    );
    expect(idleQuery?.sql).not.toContain('ORDER BY');
  });

  it('loads a game session with no event, the owner as host and no next event', async () => {
    const { service, recordedQueries } = buildService(
      loadResponder({
        // Series values a game row never carries, to prove the game kind
        // alone skips the next event read.
        session: [
          gameSessionRow({
            event_series_id: 'series-1',
            event_series_index: 2,
          }),
        ],
        nextEvents: [
          {
            slug: 'next-pride',
            title: 'Next pride',
            start_at: new Date('2026-11-01T20:00:00.000Z'),
          },
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state).not.toBeNull();
    expect(state?.kind).toBe('game');
    expect(state?.gameId).toBe('game-1');
    expect(state?.hostUserId).toBe('owner-user');
    expect(state?.openedByUserId).toBe('owner-user');
    expect(state?.eventId).toBeNull();
    expect(state?.eventSlug).toBeNull();
    expect(state?.eventTitle).toBeNull();
    expect(state?.nextEvent).toBeNull();
    expect(state?.isAdultsOnly).toBe(false);
    expect(
      recordedQueries.some((query) =>
        query.sql.includes('FROM "events" "next_event"'),
      ),
    ).toBe(false);
  });

  it('selects the session through the quiz with a left join on events', async () => {
    const { service, recordedQueries } = buildService(
      loadResponder({ session: [gameSessionRow({})] }),
    );

    await service.loadLiveState(SESSION_ID, RANDOM);

    const sessionQuery = recordedQueries.find((query) =>
      query.sql.includes('FROM "quizshow_sessions" "session"'),
    );
    const sql = sessionQuery?.sql ?? '';
    expect(sessionQuery?.params).toEqual([SESSION_ID]);
    expect(sql).toContain(
      'INNER JOIN "quizshow_quizzes" "quiz" ON "quiz"."id" = "session"."quiz_id"',
    );
    expect(sql).toContain(
      'LEFT JOIN "events" "event" ON "event"."id" = "session"."event_id"',
    );
    expect(sql).not.toContain('INNER JOIN "events"');
    expect(sql).toContain('"session"."quiz_id" AS "quiz_id"');
    expect(sql).toContain('"quiz"."owner_user_id" AS "quiz_owner_user_id"');
    expect(sql).toContain('"quiz"."is_adults_only" AS "quiz_is_adults_only"');
    expect(sql).toContain(
      `AND "session"."status" IN ('lobby', 'running', 'paused')`,
    );
  });

  it('reads isAdultsOnly for an event from formatDetails', async () => {
    const adultsEvent = buildService(
      loadResponder({
        session: [sessionRow({ event_is_adults_only: true })],
      }),
    );
    const plainEvent = buildService(
      loadResponder({
        session: [sessionRow({ event_is_adults_only: null })],
      }),
    );

    const adultsState = await adultsEvent.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );
    const plainState = await plainEvent.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    expect(adultsState?.isAdultsOnly).toBe(true);
    expect(plainState?.isAdultsOnly).toBe(false);
    expect(adultsEvent.recordedQueries[0]?.sql).toContain(
      `("event"."format_details" ->> 'isAdultsOnly') = 'true' AS "event_is_adults_only"`,
    );
  });

  it('keeps a game 18+ after its switch went off while the snapshot holds an adults round', async () => {
    const switchedOffWithAdultsRound = buildService(
      loadResponder({
        session: [
          gameSessionRow({
            quiz_is_adults_only: false,
            quiz_snapshot: ADULTS_SNAPSHOT,
          }),
        ],
      }),
    );
    const switchedOnWithoutAdultsRound = buildService(
      loadResponder({
        session: [gameSessionRow({ quiz_is_adults_only: true })],
      }),
    );
    const switchedOffWithoutAdultsRound = buildService(
      loadResponder({
        session: [gameSessionRow({ quiz_is_adults_only: false })],
      }),
    );

    const keptState = await switchedOffWithAdultsRound.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );
    const switchedOnState =
      await switchedOnWithoutAdultsRound.service.loadLiveState(
        SESSION_ID,
        RANDOM,
      );
    const plainState =
      await switchedOffWithoutAdultsRound.service.loadLiveState(
        SESSION_ID,
        RANDOM,
      );

    expect(keptState?.kind).toBe('game');
    expect(keptState?.isAdultsOnly).toBe(true);
    expect(switchedOnState?.isAdultsOnly).toBe(true);
    expect(plainState?.isAdultsOnly).toBe(false);
  });

  it('loads an event session exactly as before', async () => {
    const { service } = buildService(
      loadResponder({
        session: [sessionRow({ quiz_owner_user_id: null })],
      }),
    );
    const goneEvent = buildService(
      loadResponder({
        session: [
          sessionRow({
            event_slug: null,
            event_title: null,
            event_host_id: null,
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.kind).toBe('event');
    expect(state?.gameId).toBeNull();
    expect(state?.eventId).toBe('event-1');
    expect(state?.eventSlug).toBe('pride-night');
    expect(state?.eventTitle).toBe('Pride night');
    expect(state?.hostUserId).toBe('host-user');
    expect(state?.openedByUserId).toBe('cohost-user');
    expect(state?.isAdultsOnly).toBe(false);
    expect(state?.nextEvent).toBeNull();
    await expect(
      goneEvent.service.loadLiveState(SESSION_ID, RANDOM),
    ).resolves.toBeNull();
    expect(goneEvent.recordedQueries).toHaveLength(1);
  });

  it('finds the open sessions of games and the games of an owner', async () => {
    const sessionFinder = buildService(() => [{ id: 'session-game' }]);
    const gameFinder = buildService(() => [{ id: 'game-1' }, { id: 'game-2' }]);
    const emptyFinder = buildService();

    await expect(
      sessionFinder.service.findOpenSessionIdsForGames(['game-1', 'game-2']),
    ).resolves.toEqual(['session-game']);
    await expect(
      gameFinder.service.findGameIdsOfOwner('owner-user'),
    ).resolves.toEqual(['game-1', 'game-2']);
    await expect(
      emptyFinder.service.findOpenSessionIdsForGames([]),
    ).resolves.toEqual([]);

    expect(emptyFinder.dataSource.query).not.toHaveBeenCalled();
    const [sessionQuery] = sessionFinder.recordedQueries;
    expect(sessionQuery?.params).toEqual([['game-1', 'game-2']]);
    expect(sessionQuery?.sql).toContain(
      '"session"."quiz_id" = ANY($1::uuid[])',
    );
    expect(sessionQuery?.sql).toContain(
      `"session"."status" IN ('lobby', 'running', 'paused')`,
    );
    const [gameQuery] = gameFinder.recordedQueries;
    expect(gameQuery?.params).toEqual(['owner-user']);
    expect(gameQuery?.sql).toContain(
      'SELECT "quiz"."id" AS "id" FROM "quizshow_quizzes" "quiz" WHERE "quiz"."owner_user_id" = $1',
    );
  });

  it('stores the wheel progress with the cursor and leaves the derived fields out', async () => {
    const { service, recordedQueries } = buildService();
    const state = lobbyState(WHEEL_SNAPSHOT);
    const openWheel = spunWheel();
    state.wheelProgress = { ...spunWheelProgress(), wheel: openWheel };
    state.cursor = {
      ...state.cursor,
      status: 'running',
      phase: 'wheel',
      roundIndex: 1,
      phaseStartedAt: 45_000,
    };
    state.status = 'running';
    state.phaseCounter = 10;

    const storedCursor = toStoredCursor(state);

    expect(storedCursor).toEqual({
      phase: 'wheel',
      roundIndex: 1,
      questionIndex: null,
      roundCount: state.cursor.roundCount,
      phaseStartedAt: 45_000,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      talkStartsAt: null,
      autoAdvanceAt: null,
      podiumRevealedCount: null,
      phaseCounter: 10,
      wheelProgress: spunWheelProgress(),
    });
    expect(storedCursor.wheelProgress).not.toBe(state.wheelProgress);
    expect(storedCursor).not.toHaveProperty('roundNumber');
    expect(storedCursor).not.toHaveProperty('upNext');
    expect(storedCursor).not.toHaveProperty('canSpinForNextRound');
    expect(storedCursor).not.toHaveProperty('status');
    expect(storedCursor).not.toHaveProperty('phaseId');

    service.enqueue(state, { type: 'checkpoint' });
    openWheel.pickedCount = 5;
    openWheel.spin = null;
    state.wheelProgress.playedRoundIndexes.push(2);
    await service.flush(SESSION_ID);

    const checkpoint = recordedQueries.find((query) =>
      query.sql.includes('UPDATE "quizshow_sessions"'),
    );
    const [, , cursorJson] = checkpoint?.params ?? [];
    const queuedCursor = JSON.parse(String(cursorJson)) as Record<
      string,
      unknown
    >;
    expect(queuedCursor.wheelProgress).toEqual(spunWheelProgress());
    expect(queuedCursor).not.toHaveProperty('roundNumber');
    expect(queuedCursor).not.toHaveProperty('upNext');
    expect(queuedCursor).not.toHaveProperty('canSpinForNextRound');
  });

  it('reloads an open wheel with its spin and recomputes the cursor fields', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'paused',
            paused_at: new Date(48_000),
            quiz_snapshot: WHEEL_SNAPSHOT,
            cursor: storedWheelCursor({}),
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state).not.toBeNull();
    if (state === null) return;
    expect(state.wheelProgress).toEqual(spunWheelProgress());
    expect(state.status).toBe('paused');
    expect(state.pausedAt).toBe(48_000);
    // Caption This counts 1 and the pick-a-question wheel counts 1; the
    // stored 99 is ignored. Caption This and the opened wheel make round 2.
    expect(state.cursor).toEqual(
      expect.objectContaining({
        phaseId: '10',
        status: 'paused',
        phase: 'wheel',
        roundIndex: 1,
        questionIndex: null,
        isRestartRecovery: false,
        roundCount: 2,
        roundNumber: 2,
        upNext: null,
        canSpinForNextRound: false,
        deadline: null,
        pausedRemainingMs: null,
      }),
    );
    expect(state.current).toBeNull();
  });

  it('a running row in wheel reloads as stored with its spin and no replay flag', async () => {
    // Boot recovery pauses the row before any load; a row still running in
    // `wheel` keeps its status, because `wheel` is no replay phase.
    const { service, recordedQueries } = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'running',
            quiz_snapshot: WHEEL_SNAPSHOT,
            cursor: storedWheelCursor({}),
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.status).toBe('running');
    expect(state?.cursor.status).toBe('running');
    expect(state?.cursor.isRestartRecovery).toBe(false);
    expect(state?.pausedAt).toBeNull();
    expect(state?.wheelProgress.wheel?.spin).toEqual(wheelSpin());
    await service.flush(SESSION_ID);
    expect(
      recordedQueries.some((query) =>
        query.sql.includes('UPDATE "quizshow_sessions"'),
      ),
    ).toBe(false);
  });

  it('a session opened before the wheel reloads as in-order play', async () => {
    const cursorBeforeWheel = {
      phase: 'leaderboard',
      roundIndex: 2,
      questionIndex: null,
      roundCount: 4,
      phaseStartedAt: 60_000,
      deadline: null,
      extraTimeDeadline: null,
      pausedRemainingMs: null,
      pausedExtraTimeRemainingMs: null,
      isRestartRecovery: false,
      phaseCounter: 18,
    };
    const leaderboardLoad = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'paused',
            paused_at: new Date(61_000),
            quiz_snapshot: SNAPSHOT_BEFORE_WHEEL,
            cursor: cursorBeforeWheel,
          }),
        ],
      }),
    );
    const lobbyLoad = buildService(
      loadResponder({
        session: [
          sessionRow({
            status: 'lobby',
            quiz_snapshot: SNAPSHOT_BEFORE_WHEEL,
            cursor: {
              ...cursorBeforeWheel,
              phase: 'lobby',
              roundIndex: null,
              phaseStartedAt: null,
              phaseCounter: 0,
            },
          }),
        ],
      }),
    );

    const leaderboardState = await leaderboardLoad.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );
    const lobbyStateLoaded = await lobbyLoad.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    expect(leaderboardState?.wheelProgress).toEqual({
      playedRoundIndexes: [0, 1, 2],
      openedWheelRoundIndexes: [],
      closedWheelRoundIndexes: [],
      wheel: null,
      wheelBonusAward: null,
    });
    expect(leaderboardState?.cursor).toEqual(
      expect.objectContaining({
        phase: 'leaderboard',
        roundIndex: 2,
        roundCount: 4,
        roundNumber: 3,
        upNext: { kind: 'round', roundIndex: 3 },
        // One unplayed round is too few for an unplanned spin.
        canSpinForNextRound: false,
        isRestartRecovery: false,
      }),
    );
    expect(lobbyStateLoaded?.wheelProgress).toEqual(emptyWheelProgress());
    expect(lobbyStateLoaded?.cursor).toEqual(
      expect.objectContaining({
        phase: 'lobby',
        roundIndex: null,
        roundCount: 4,
        roundNumber: 0,
        upNext: { kind: 'round', roundIndex: 0 },
        canSpinForNextRound: false,
      }),
    );
  });

  it('writes the wheel bonus as absolute scores in one transaction', async () => {
    const playersOnly = buildService();
    const playersState = lobbyState();
    playersOnly.service.enqueueBatch(playersState, [
      {
        type: 'save_wheel_bonus',
        players: [{ playerId: 'p1', score: 1500 }],
        teams: [],
      },
      { type: 'checkpoint' },
    ]);
    await playersOnly.service.flush(SESSION_ID);

    expect(playersOnly.dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(playersOnly.recordedQueries).toHaveLength(2);
    expect(
      playersOnly.recordedQueries.every(
        (query) => query.transactionNumber === 1,
      ),
    ).toBe(true);
    const [bonusUpdate, checkpoint] = playersOnly.recordedQueries;
    expect(bonusUpdate?.sql).toContain('UPDATE "quizshow_players" "player"');
    expect(bonusUpdate?.sql).toContain(
      'FROM unnest($2::uuid[], $3::int[]) AS "bonus"("id", "score")',
    );
    expect(bonusUpdate?.sql).toContain('SET "score" = "bonus"."score"');
    expect(bonusUpdate?.params).toEqual([SESSION_ID, ['p1'], [1500]]);
    expect(checkpoint?.sql).toContain('UPDATE "quizshow_sessions"');
    expect(
      playersOnly.recordedQueries.some((query) =>
        query.sql.includes('"quizshow_teams"'),
      ),
    ).toBe(false);

    const teamsOnly = buildService();
    teamsOnly.service.enqueue(lobbyState(), {
      type: 'save_wheel_bonus',
      players: [],
      teams: [{ teamId: 't1', score: 750 }],
    });
    await teamsOnly.service.flush(SESSION_ID);

    expect(teamsOnly.recordedQueries).toHaveLength(1);
    const [teamsUpdate] = teamsOnly.recordedQueries;
    expect(teamsUpdate?.sql).toContain('UPDATE "quizshow_teams" "team"');
    expect(teamsUpdate?.sql).toContain(
      'FROM unnest($2::uuid[], $3::int[]) AS "bonus"("id", "score")',
    );
    expect(teamsUpdate?.params).toEqual([SESSION_ID, ['t1'], [750]]);
    expect(teamsUpdate?.transactionNumber).toBe(1);

    const nothingAwarded = buildService();
    nothingAwarded.service.enqueue(lobbyState(), {
      type: 'save_wheel_bonus',
      players: [],
      teams: [],
    });
    await nothingAwarded.service.flush(SESSION_ID);

    expect(nothingAwarded.recordedQueries).toHaveLength(0);
    expect(nothingAwarded.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('works back to the open phase of a wheel question on reload', async () => {
    // Phase counter path: wheel (10), read (11), open (12), reveal (13).
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            quiz_snapshot: WHEEL_SNAPSHOT,
            cursor: storedWheelCursor({
              phase: 'reveal',
              roundIndex: 2,
              questionIndex: 0,
              phaseStartedAt: 70_000,
              phaseCounter: 13,
              wheelProgress: {
                ...spunWheelProgress(),
                wheel: {
                  ...spunWheel(),
                  askedCounts: [1, 0],
                  pickedCount: 1,
                  spin: null,
                  playingRoundIndex: 2,
                },
              },
            }),
            question_log: [
              logEntry({ questionId: 'question-choice', roundIndex: 2 }),
            ],
          }),
        ],
        players: [playerRow({ id: 'player-ana', score: 1_100, streak: 1 })],
        answers: [
          answerRow({
            id: 'answer-ana',
            player_id: 'player-ana',
            question_id: 'question-choice',
            payload: { type: 'multiple_choice', optionIndex: 0 },
            elapsed_ms: 1_200,
            is_correct: true,
            points_awarded: 1_100,
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.cursor.phaseId).toBe('13');
    expect(state?.current?.roundIndex).toBe(2);
    expect(state?.current?.answers.get('player-ana')?.phaseId).toBe('12');
    expect(state?.current?.answers.get('player-ana')?.streakBonus).toBe(
      streakBonusFor(1),
    );
  });

  it('keeps wheel out of the restart replay phases', () => {
    expect(QUIZSHOW_RESTART_REPLAY_PHASES).not.toContain('wheel');
  });

  it('lists only logged questions in the recap of a night with a wheel', async () => {
    const { service, recordedQueries } = buildService((sql) => {
      if (sql.includes('WITH "finished" AS (')) return [{ id: SESSION_ID }];
      if (sql.includes('GROUP BY "answer"."question_id"')) {
        return [
          {
            question_id: 'question-choice',
            answer_count: 2,
            correct_count: 1,
            average_elapsed_ms: 1_000,
          },
        ];
      }
      return [];
    });
    const state = lobbyState(WHEEL_SNAPSHOT);
    state.status = 'finished';
    state.phaseCounter = 30;
    state.cursor = {
      ...state.cursor,
      phaseId: '30',
      status: 'finished',
      phase: 'ended',
      phaseStartedAt: 130_000,
    };
    state.questionLog.push(
      logEntry({ questionId: 'question-choice', roundIndex: 2 }),
      logEntry({
        questionId: 'question-lie',
        roundIndex: 3,
        roundKind: 'lie_detector',
        type: 'prompt',
      }),
    );

    service.enqueue(state, {
      type: 'finish',
      podium: [],
      placings: {},
      shouldCountGame: false,
    });
    await service.flush(SESSION_ID);

    const resultsInsert = recordedQueries.find((query) =>
      query.sql.includes('INSERT INTO "quizshow_results"'),
    );
    const recap = JSON.parse(String(resultsInsert?.params[3])) as {
      questionsPlayed: number;
      questions: Array<{
        roundIndex: number;
        roundKind: string;
        percentCorrect: number | null;
      }>;
    };
    expect(recap.questionsPlayed).toBe(2);
    expect(recap.questions).toHaveLength(2);
    expect(recap.questions.map((question) => question.roundIndex)).toEqual([
      2, 3,
    ]);
    expect(
      recap.questions.some((question) => question.roundKind === 'wheel'),
    ).toBe(false);
    expect(recap.questions[0]?.percentCorrect).toBe(50);
    expect(recap.questions[1]?.percentCorrect).toBeNull();
  });
});

/** A quiz round whose questions score 0: the first playable row of a warm-up night. */
const WARM_UP_ROUND: QuizshowSnapshotRound = {
  ...QUIZ_ROUND,
  id: 'round-warm-up',
  settings: { ...ROUND_SETTINGS, isWarmUp: true },
  questions: QUIZ_ROUND.questions.slice(0, 1),
};

const POLL_OPTIONS = [
  { id: 'pop', text: { en: 'Pop', pt: 'Pop' } },
  { id: 'disco', text: { en: 'Disco', pt: 'Disco' } },
];

/** A quiz round with a poll and the order question. */
const POLL_ROUND: QuizshowSnapshotRound = {
  ...QUIZ_ROUND,
  id: 'round-poll',
  questions: [
    {
      id: 'question-poll',
      type: 'poll',
      prompt: { en: 'Pick a genre', pt: 'Escolhe um género' },
      mediaRef: null,
      mediaUrl: null,
      ...V2_QUESTION_FIELDS,
      timeLimitSeconds: null,
      points: 1000,
      options: POLL_OPTIONS,
      answer: null,
      acceptedAnswers: [],
      shownOptions: POLL_OPTIONS,
    },
    ...QUIZ_ROUND.questions.slice(1),
  ],
};

const RECAP_SNAPSHOT: QuizshowSessionSnapshot = {
  ...SNAPSHOT,
  rounds: [WARM_UP_ROUND, POLL_ROUND],
};

/** A snapshot frozen before live v2: single-correct MC and only the question fields and keys it had then. */
const PRE_V2_SNAPSHOT = {
  title: 'Pride night quiz',
  languages: 'both',
  screenLanguage: 'en',
  rounds: [
    {
      id: 'round-quiz',
      kind: 'quiz',
      title: { en: 'Icons', pt: 'Ícones' },
      contentLabel: 'none',
      settings: SETTINGS_BEFORE_WHEEL,
      questions: [
        {
          id: 'question-choice',
          type: 'multiple_choice',
          prompt: { en: 'Who sang Believe?', pt: 'Quem cantou Believe?' },
          mediaRef: null,
          mediaUrl: null,
          timeLimitSeconds: null,
          points: 1000,
          options: [
            { id: 'cher', text: { en: 'Cher', pt: 'Cher' } },
            { id: 'kylie', text: { en: 'Kylie', pt: 'Kylie' } },
          ],
          answer: { correctIndex: 0 },
          acceptedAnswers: [],
          shownOptions: [
            { id: 'cher', text: { en: 'Cher', pt: 'Cher' } },
            { id: 'kylie', text: { en: 'Kylie', pt: 'Kylie' } },
          ],
        },
      ],
    },
  ],
};

/** A stored cursor as live v2 writes it, in `reveal` on the MC question. */
function storedRevealCursor(overrides: Record<string, unknown> = {}) {
  return {
    phase: 'reveal',
    roundIndex: 0,
    questionIndex: 0,
    roundCount: 3,
    phaseStartedAt: 30_000,
    deadline: null,
    extraTimeDeadline: null,
    pausedRemainingMs: null,
    pausedExtraTimeRemainingMs: null,
    isRestartRecovery: false,
    talkStartsAt: null,
    autoAdvanceAt: null,
    podiumRevealedCount: null,
    phaseCounter: 6,
    wheelProgress: { ...emptyWheelProgress(), playedRoundIndexes: [0] },
    ...overrides,
  };
}

const GIVING_SELECT = `SELECT "community"."slug" AS "community_slug", "community"."name" AS "community_name"`;

describe('QuizshowPersistenceService live v2', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Runs one operation through the queue and answers the statements it sent. */
  async function writeOf(
    state: QuizshowLiveState,
    operation: Parameters<QuizshowPersistenceService['enqueue']>[1],
  ) {
    const { service, recordedQueries } = buildService();
    service.enqueue(state, operation);
    await service.flush(state.sessionId);
    return recordedQueries;
  }

  it('merges a host correction into answer_key_overrides under the question id', async () => {
    const queries = await writeOf(lobbyState(), {
      type: 'set_answer_key_override',
      questionId: 'question-choice',
      keyOverride: { type: 'multiple_choice', correctIndexes: [1] },
      acceptedTexts: ['cher'],
    });

    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe(
      `UPDATE "quizshow_sessions" SET "answer_key_overrides" = "answer_key_overrides" || jsonb_build_object($2::text, $3::jsonb) WHERE "id" = $1`,
    );
    expect(queries[0]?.params).toEqual([
      SESSION_ID,
      'question-choice',
      JSON.stringify({
        keyOverride: { type: 'multiple_choice', correctIndexes: [1] },
        acceptedTexts: ['cher'],
      }),
    ]);
  });

  it('writes an adjusted total to the player or the team of the session', async () => {
    const playerQueries = await writeOf(lobbyState(), {
      type: 'adjust_score',
      kind: 'player',
      entrantId: 'player-ana',
      score: 1_500,
    });
    const teamQueries = await writeOf(lobbyState(), {
      type: 'adjust_score',
      kind: 'team',
      entrantId: 'team-red',
      score: 0,
    });

    expect(playerQueries[0]?.sql).toBe(
      `UPDATE "quizshow_players" SET "score" = $3 WHERE "session_id" = $1 AND "id" = $2`,
    );
    expect(playerQueries[0]?.params).toEqual([SESSION_ID, 'player-ana', 1_500]);
    expect(teamQueries[0]?.sql).toBe(
      `UPDATE "quizshow_teams" SET "score" = $3 WHERE "session_id" = $1 AND "id" = $2`,
    );
    expect(teamQueries[0]?.params).toEqual([SESSION_ID, 'team-red', 0]);
  });

  it('appends a paired device with ISO times, removes the dropped ids and copies every other stored entry as it is', async () => {
    const state = lobbyState();
    // Memory still holds the helper id that account erasure scrubbed in the row.
    state.pairedDevices = [
      {
        pairingId: 'pairing-helper',
        kind: 'helper',
        helperUserId: 'erased-helper-user',
        helperName: 'Sam',
        pairedAt: Date.parse('2026-11-24T19:00:00.000Z'),
        revokedAt: Date.parse('2026-11-24T19:30:00.000Z'),
        connectedSocketCount: 0,
      },
    ];
    const addedScreen = {
      pairingId: 'pairing-tv',
      kind: 'screen' as const,
      helperUserId: null,
      helperName: null,
      pairedAt: Date.parse('2026-11-24T20:00:00.000Z'),
      revokedAt: null,
      connectedSocketCount: 2,
    };
    state.pairedDevices.push(addedScreen);

    const queries = await writeOf(state, {
      type: 'add_paired_device',
      device: addedScreen,
      droppedPairingIds: ['pairing-old'],
    });

    expect(queries).toHaveLength(1);
    const sql = queries[0]?.sql ?? '';
    expect(sql).toContain('SET "paired_devices" = (');
    expect(sql).toContain(
      `jsonb_agg("stored"."device" ORDER BY "stored"."position")`,
    );
    expect(sql).toContain(
      `FROM jsonb_array_elements("paired_devices") WITH ORDINALITY AS "stored"("device", "position")`,
    );
    expect(sql).toContain(
      `WHERE NOT COALESCE("stored"."device" ->> 'pairingId' = ANY($3::text[]), false)`,
    );
    expect(sql).toContain(') || $2::jsonb');
    // Only the new device is written from memory; the stored helper entry is
    // never rewritten, so its scrubbed helper id stays scrubbed.
    expect(queries[0]?.params).toEqual([
      SESSION_ID,
      JSON.stringify([
        {
          pairingId: 'pairing-tv',
          kind: 'screen',
          helperUserId: null,
          pairedAt: '2026-11-24T20:00:00.000Z',
          revokedAt: null,
        },
      ]),
      ['pairing-old', 'pairing-tv'],
    ]);
    expect(JSON.stringify(queries[0]?.params)).not.toContain(
      'erased-helper-user',
    );
  });

  it('rewrites the revoked pairing in place and keeps the array order', async () => {
    const queries = await writeOf(lobbyState(), {
      type: 'revoke_paired_device',
      pairingId: 'pairing-tv',
      revokedAt: Date.parse('2026-11-24T21:00:00.000Z'),
    });

    expect(queries).toHaveLength(1);
    const sql = queries[0]?.sql ?? '';
    expect(sql).toContain('SET "paired_devices" = (');
    expect(sql).toContain(`CASE WHEN "stored"."device" ->> 'pairingId' = $2`);
    expect(sql).toContain(
      `THEN "stored"."device" || jsonb_build_object('revokedAt', $3::text)`,
    );
    expect(sql).toContain('ORDER BY "stored"."position"');
    expect(sql).toContain(
      `FROM jsonb_array_elements("paired_devices") WITH ORDINALITY AS "stored"("device", "position")`,
    );
    expect(sql).toContain(`'[]'::jsonb`);
    expect(sql).toContain('WHERE "id" = $1');
    expect(queries[0]?.params).toEqual([
      SESSION_ID,
      'pairing-tv',
      '2026-11-24T21:00:00.000Z',
    ]);
  });

  it('writes both session flags from the state', async () => {
    const state = lobbyState();
    state.isJoinLocked = true;
    state.isAutoAdvanceOn = false;

    const queries = await writeOf(state, { type: 'set_session_flags' });

    expect(queries[0]?.sql).toBe(
      `UPDATE "quizshow_sessions" SET "is_join_locked" = $2, "is_auto_advance_on" = $3 WHERE "id" = $1`,
    );
    expect(queries[0]?.params).toEqual([SESSION_ID, true, false]);
  });

  it('replaces the stored snapshot with the one the state holds', async () => {
    const state = lobbyState();
    state.snapshot = RECAP_SNAPSHOT;

    const queries = await writeOf(state, { type: 'replace_snapshot' });

    expect(queries[0]?.sql).toBe(
      `UPDATE "quizshow_sessions" SET "quiz_snapshot" = $2::jsonb WHERE "id" = $1`,
    );
    expect(queries[0]?.params).toEqual([
      SESSION_ID,
      JSON.stringify(RECAP_SNAPSHOT),
    ]);
  });

  it('writes left_at on players and is_host_made on teams', async () => {
    const leftPlayer = { ...livePlayer('player-ana'), leftAt: 70_000 };
    const insertQueries = await writeOf(lobbyState(), {
      type: 'insert_player',
      player: leftPlayer,
    });
    const leaveQueries = await writeOf(lobbyState(), {
      type: 'update_player',
      playerId: 'player-ana',
      fields: { leftAt: 70_000 },
    });
    const rejoinQueries = await writeOf(lobbyState(), {
      type: 'update_player',
      playerId: 'player-ana',
      fields: { leftAt: null },
    });
    const teamQueries = await writeOf(lobbyState(), {
      type: 'insert_team',
      team: { ...liveTeam('team-1'), isHostMade: true },
    });

    expect(insertQueries[0]?.sql).toContain('"joined_at", "left_at")');
    expect(insertQueries[0]?.sql).toContain('$14, $15)');
    expect(insertQueries[0]?.params[14]).toEqual(new Date(70_000));
    expect(leaveQueries[0]?.sql).toBe(
      `UPDATE "quizshow_players" SET "left_at" = $3 WHERE "session_id" = $1 AND "id" = $2`,
    );
    expect(leaveQueries[0]?.params).toEqual([
      SESSION_ID,
      'player-ana',
      new Date(70_000),
    ]);
    expect(rejoinQueries[0]?.params).toEqual([SESSION_ID, 'player-ana', null]);
    expect(teamQueries[0]?.sql).toContain('"created_at", "is_host_made")');
    expect(teamQueries[0]?.sql).toContain('$8, $9)');
    expect(teamQueries[0]?.params[8]).toBe(true);
  });

  it('checkpoints the talk, auto-advance and podium cursor keys', async () => {
    const state = lobbyState();
    state.status = 'running';
    state.cursor = {
      ...state.cursor,
      status: 'running',
      phase: 'podium',
      talkStartsAt: null,
      autoAdvanceAt: 99_000,
      podiumRevealedCount: 2,
    };

    const queries = await writeOf(state, { type: 'checkpoint' });

    expect(JSON.parse(String(queries[0]?.params[2]))).toEqual(
      expect.objectContaining({
        talkStartsAt: null,
        autoAdvanceAt: 99_000,
        podiumRevealedCount: 2,
      }),
    );
  });

  it('ends a practice session with no results row', async () => {
    const { service, recordedQueries } = buildService((sql) =>
      sql.includes('WITH "finished" AS (') ? [{ id: SESSION_ID }] : [],
    );
    const state = lobbyState();
    state.isPractice = true;
    state.status = 'finished';
    state.cursor = {
      ...state.cursor,
      status: 'finished',
      phase: 'ended',
      phaseStartedAt: 120_000,
    };
    state.questionLog.push(logEntry({ questionId: 'question-choice' }));

    service.enqueue(state, {
      type: 'finish',
      podium: [],
      placings: {},
      shouldCountGame: false,
    });
    await service.flush(SESSION_ID);

    expect(recordedQueries).toHaveLength(1);
    expect(recordedQueries[0]?.sql).toContain(`SET "status" = 'finished'`);
    // A practice finish clears the host's accepted texts as a scored one does.
    expect(recordedQueries[0]?.sql).toContain(
      `"answer_key_overrides" = '{}'::jsonb`,
    );
    expect(
      recordedQueries.some((query) =>
        query.sql.includes('INSERT INTO "quizshow_results"'),
      ),
    ).toBe(false);
    expect(
      recordedQueries.some((query) =>
        query.sql.includes('GROUP BY "answer"."question_id"'),
      ),
    ).toBe(false);
  });

  it('numbers nothing for a practice finish and emits nothing', async () => {
    const { service, eventEmitter, recordedQueries } = buildService((sql) =>
      sql.includes('WITH "finished"')
        ? [{ id: SESSION_ID, event_game_number: null }]
        : [],
    );
    const state = endedEventState();
    state.isPractice = true;

    service.enqueue(state, WINNING_FINISH);
    await service.flush(SESSION_ID);

    expect(recordedQueries).toHaveLength(1);
    expect(recordedQueries[0]?.params[4]).toBe(false);
    expect(
      recordedQueries.some((query) =>
        query.sql.includes('INSERT INTO "quizshow_results"'),
      ),
    ).toBe(false);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('stores warm-up and corrected flags with the recap and leaves the standings out', async () => {
    const { service, recordedQueries } = buildService((sql) => {
      if (sql.includes('WITH "finished" AS (')) return [{ id: SESSION_ID }];
      if (sql.includes('GROUP BY "answer"."question_id"')) {
        return [
          {
            question_id: 'question-choice',
            answer_count: 3,
            correct_count: 3,
            average_elapsed_ms: 1_000,
          },
          {
            question_id: 'question-poll',
            answer_count: 3,
            correct_count: 0,
            average_elapsed_ms: 2_000,
          },
          {
            question_id: 'question-order',
            answer_count: 3,
            correct_count: 1,
            average_elapsed_ms: 3_000,
          },
        ];
      }
      return [];
    });
    const state = lobbyState(RECAP_SNAPSHOT);
    for (const [playerId, screenName, score] of [
      ['player-caz', 'Caz', 500],
      ['player-bea', 'Bea', 2_000],
      ['player-ana', 'Ana', 2_000],
    ] as const) {
      state.players.set(playerId, {
        ...livePlayer(playerId),
        screenName,
        score,
      });
    }
    state.status = 'finished';
    state.cursor = {
      ...state.cursor,
      status: 'finished',
      phase: 'ended',
      phaseStartedAt: 120_000,
    };
    state.questionLog.push(
      logEntry({ questionId: 'question-choice', eligibleCount: 3 }),
      logEntry({
        questionId: 'question-poll',
        roundIndex: 1,
        type: 'poll',
        eligibleCount: 3,
      }),
      logEntry({
        questionId: 'question-order',
        roundIndex: 1,
        questionIndex: 1,
        type: 'order',
        eligibleCount: 3,
      }),
    );
    state.correctedQuestionIds = new Set(['question-order']);

    service.enqueue(state, {
      type: 'finish',
      podium: [],
      placings: { 'player-ana': 1, 'player-bea': 1, 'player-caz': 3 },
      shouldCountGame: false,
    });
    await service.flush(SESSION_ID);

    const resultsInsert = recordedQueries.find((query) =>
      query.sql.includes('INSERT INTO "quizshow_results"'),
    );
    const recap = JSON.parse(String(resultsInsert?.params[3])) as Record<
      string,
      unknown
    >;
    // Standings name every entrant with no member id, so the results card
    // builds them at read time from the player and team rows.
    expect(recap).not.toHaveProperty('standings');
    expect(Object.keys(recap).sort()).toEqual([
      'answersGiven',
      'questions',
      'questionsPlayed',
    ]);
    expect(String(resultsInsert?.params[3])).not.toContain('Caz');
    expect(recap.questions).toEqual([
      expect.objectContaining({
        type: 'multiple_choice',
        percentCorrect: null,
        averageAnswerMs: 1_000,
        isWarmUp: true,
        wasCorrected: false,
      }),
      expect.objectContaining({
        type: 'poll',
        percentCorrect: null,
        averageAnswerMs: 2_000,
        isWarmUp: false,
        wasCorrected: false,
      }),
      expect.objectContaining({
        type: 'order',
        percentCorrect: 33,
        averageAnswerMs: 3_000,
        isWarmUp: false,
        wasCorrected: true,
      }),
    ]);
  });

  it('loads a pre-v2 row with normalised questions, null cursor keys and the full podium', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(77_000);
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            event_id: 'event-1',
            quiz_snapshot: PRE_V2_SNAPSHOT,
            cursor: {
              phase: 'podium',
              roundIndex: null,
              questionIndex: null,
              roundCount: 1,
              phaseStartedAt: 90_000,
              deadline: null,
              extraTimeDeadline: null,
              pausedRemainingMs: null,
              pausedExtraTimeRemainingMs: null,
              isRestartRecovery: false,
              phaseCounter: 12,
            },
            question_log: [logEntry({ questionId: 'question-choice' })],
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', screen_name: 'Ana', score: 3_000 }),
          playerRow({ id: 'player-bea', screen_name: 'Bea', score: 2_000 }),
          playerRow({ id: 'player-caz', screen_name: 'Caz', score: 1_000 }),
          playerRow({
            id: 'player-dee',
            screen_name: 'Dee',
            score: 4_000,
            left_at: new Date(60_000),
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state).not.toBeNull();
    if (state === null) return;
    const question = state.snapshot.rounds[0]?.questions[0];
    expect(question?.answer).toEqual({ correctIndexes: [0] });
    expect(question?.mediaAlt).toEqual({ en: '', pt: '' });
    expect(question?.mediaReveal).toBe('instant');
    expect(state.snapshot.rounds[0]?.settings.isWarmUp).toBe(false);
    expect(state.snapshot.rounds[0]?.settings.talkSeconds).toBe(0);
    expect(state.snapshot.sourceUpdatedAt).toBe('');
    expect(state.cursor.talkStartsAt).toBeNull();
    expect(state.cursor.autoAdvanceAt).toBeNull();
    // The left player is out of the entrants, so the podium is Ana, Bea, Caz.
    expect(state.podium?.map((entry) => entry.name)).toEqual([
      'Ana',
      'Bea',
      'Caz',
    ]);
    expect(state.cursor.podiumRevealedCount).toBe(3);
    expect(state.players.get('player-dee')?.leftAt).toBe(60_000);
    expect(state.players.get('player-ana')?.leftAt).toBeNull();
    expect(
      [...state.players.values()].every(
        (player) => player.disconnectedAt === 77_000,
      ),
    ).toBe(true);
    expect(state.isPractice).toBe(false);
    expect(state.isJoinLocked).toBe(false);
    expect(state.isAutoAdvanceOn).toBe(false);
    expect(state.pairedDevices).toEqual([]);
    expect(state.guestPushSentAt).toBeNull();
    expect(state.adjustRequestIds).toEqual([]);
    expect(state.correctedQuestionIds).toEqual(new Set());
  });

  it('keeps a stored podium count and reads the session flags', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: storedRevealCursor({
              phase: 'podium',
              roundIndex: null,
              questionIndex: null,
              podiumRevealedCount: 1,
            }),
            is_join_locked: true,
            is_auto_advance_on: true,
            guest_push_sent_at: new Date(60_000),
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', screen_name: 'Ana', score: 3_000 }),
          playerRow({ id: 'player-bea', screen_name: 'Bea', score: 2_000 }),
        ],
        teams: [],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.cursor.podiumRevealedCount).toBe(1);
    expect(state?.isJoinLocked).toBe(true);
    expect(state?.isAutoAdvanceOn).toBe(true);
    expect(state?.guestPushSentAt).toBe(60_000);
  });

  it('loads the host correction of the current question and leaves the rescore memory empty', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: storedRevealCursor(),
            question_log: [logEntry({ questionId: 'question-choice' })],
            answer_key_overrides: {
              'question-choice': {
                keyOverride: { type: 'multiple_choice', correctIndexes: [1] },
                acceptedTexts: [],
              },
              'question-earlier': {
                keyOverride: null,
                acceptedTexts: ['kylie'],
              },
            },
          }),
        ],
        players: [
          playerRow({ id: 'player-ana', joined_at: new Date(5_000) }),
          playerRow({ id: 'player-bea', joined_at: new Date(5_100) }),
        ],
        answers: [
          answerRow({
            id: 'answer-ana',
            player_id: 'player-ana',
            question_id: 'question-choice',
            payload: { type: 'multiple_choice', optionIndex: 1 },
            is_correct: true,
            points_awarded: 1_000,
          }),
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    const current = state?.current ?? null;
    expect(current).not.toBeNull();
    if (current === null || state === null) return;
    expect(current.keyOverride).toEqual({
      type: 'multiple_choice',
      correctIndexes: [1],
    });
    expect(current.acceptedTexts).toEqual(new Set());
    expect(current.wasCorrected).toBe(true);
    expect(current.streakBeforeByPlayer.size).toBe(0);
    expect(current.awayPlayerIds.size).toBe(0);
    expect(current.answersById.get('answer-ana')).toBe(
      current.answers.get('player-ana'),
    );
    expect(state.correctedQuestionIds).toEqual(
      new Set(['question-choice', 'question-earlier']),
    );
  });

  it('loads a play with no correction as uncorrected', async () => {
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            cursor: storedRevealCursor(),
            question_log: [logEntry({ questionId: 'question-choice' })],
          }),
        ],
        players: [playerRow({ id: 'player-ana' })],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.current?.keyOverride).toBeNull();
    expect(state?.current?.acceptedTexts).toEqual(new Set());
    expect(state?.current?.wasCorrected).toBe(false);
  });

  it('loads paired devices with the helper first names from one query', async () => {
    const { service, recordedQueries } = buildService(
      loadResponder({
        session: [
          sessionRow({
            paired_devices: [
              {
                pairingId: 'pairing-tv',
                kind: 'screen',
                helperUserId: null,
                pairedAt: '2026-11-24T20:00:00.000Z',
                revokedAt: null,
              },
              {
                pairingId: 'pairing-helper',
                kind: 'helper',
                helperUserId: 'helper-user',
                pairedAt: '2026-11-24T20:01:00.000Z',
                revokedAt: '2026-11-24T20:30:00.000Z',
              },
              {
                pairingId: 'pairing-gone',
                kind: 'helper',
                helperUserId: 'gone-user',
                pairedAt: '2026-11-24T20:02:00.000Z',
                revokedAt: null,
              },
            ],
          }),
        ],
        helperNames: [{ user_id: 'helper-user', first_name: 'Rui' }],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.pairedDevices).toEqual([
      {
        pairingId: 'pairing-tv',
        kind: 'screen',
        helperUserId: null,
        helperName: null,
        pairedAt: Date.parse('2026-11-24T20:00:00.000Z'),
        revokedAt: null,
        connectedSocketCount: 0,
      },
      {
        pairingId: 'pairing-helper',
        kind: 'helper',
        helperUserId: 'helper-user',
        helperName: 'Rui',
        pairedAt: Date.parse('2026-11-24T20:01:00.000Z'),
        revokedAt: Date.parse('2026-11-24T20:30:00.000Z'),
        connectedSocketCount: 0,
      },
      {
        pairingId: 'pairing-gone',
        kind: 'helper',
        helperUserId: 'gone-user',
        helperName: null,
        pairedAt: Date.parse('2026-11-24T20:02:00.000Z'),
        revokedAt: null,
        connectedSocketCount: 0,
      },
    ]);
    const helperQueries = recordedQueries.filter((query) =>
      query.sql.includes('FROM "profiles" "profile"'),
    );
    expect(helperQueries).toHaveLength(1);
    expect(helperQueries[0]?.params).toEqual([['helper-user', 'gone-user']]);
  });

  it('names reloaded helpers by the pairing-time rule: trimmed, and null for a blank or blocked first name', async () => {
    const helperDevice = (pairingId: string, helperUserId: string) => ({
      pairingId,
      kind: 'helper',
      helperUserId,
      pairedAt: '2026-11-24T20:01:00.000Z',
      revokedAt: null,
    });
    const { service } = buildService(
      loadResponder({
        session: [
          sessionRow({
            paired_devices: [
              helperDevice('pairing-padded', 'padded-user'),
              helperDevice('pairing-blank', 'blank-user'),
              helperDevice('pairing-blocked', 'blocked-user'),
            ],
          }),
        ],
        helperNames: [
          { user_id: 'padded-user', first_name: '  Rui  ' },
          { user_id: 'blank-user', first_name: '   ' },
          { user_id: 'blocked-user', first_name: BLOCKED_TERMS[0] ?? '' },
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(
      state?.pairedDevices.map((device) => [
        device.pairingId,
        device.helperName,
      ]),
    ).toEqual([
      ['pairing-padded', quizshowHelperNameFromFirstName('  Rui  ')],
      ['pairing-blank', null],
      ['pairing-blocked', null],
    ]);
    expect(state?.pairedDevices[0]?.helperName).toBe('Rui');
  });

  it('sends no helper name query when no helper is paired', async () => {
    const { service, recordedQueries } = buildService(
      loadResponder({ session: [sessionRow({})] }),
    );

    await service.loadLiveState(SESSION_ID, RANDOM);

    expect(
      recordedQueries.some((query) =>
        query.sql.includes('FROM "profiles" "profile"'),
      ),
    ).toBe(false);
  });

  it('resolves the giving link of a public community with a giving method', async () => {
    const { service, recordedQueries } = buildService(
      loadResponder({
        session: [sessionRow({})],
        giving: [
          { community_slug: 'lisbon-queer-hikers', community_name: 'Hikers' },
        ],
      }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.giving).toEqual({
      communitySlug: 'lisbon-queer-hikers',
      communityName: 'Hikers',
    });
    const givingQuery = recordedQueries.find((query) =>
      query.sql.includes('FROM "events" "event"'),
    );
    expect(givingQuery?.params).toEqual(['event-1']);
    const sql = givingQuery?.sql ?? '';
    // Only the slug and the name are selected: no giving method value.
    expect(sql.slice(0, sql.indexOf('FROM')).trim()).toBe(GIVING_SELECT);
    expect(sql).toContain(
      `JOIN "communities" "community" ON "community"."id" = "event"."community_id"`,
    );
    expect(sql).toContain(`"community"."archived_at" IS NULL`);
    expect(sql).toContain(`"community"."access_tier" = 'public'`);
    expect(sql).toContain(`"moderation"."subject_type" = 'community'`);
    expect(sql).toContain(`"moderation"."subject_id" = "community"."slug"`);
    expect(sql).toContain(
      `("moderation"."hidden_at" IS NOT NULL OR "moderation"."removed_at" IS NOT NULL)`,
    );
    expect(sql).toContain(
      `EXISTS (SELECT 1 FROM "community_giving_methods" "method" WHERE "method"."community_id" = "community"."id")`,
    );
  });

  it.each([
    ['a hidden or removed community'],
    ['an archived community'],
    ['a request tier community'],
    ['a community with no giving method'],
  ])('reads no giving link for %s (the query matches no row)', async () => {
    const { service } = buildService(
      loadResponder({ session: [sessionRow({})], giving: [] }),
    );

    const state = await service.loadLiveState(SESSION_ID, RANDOM);

    expect(state?.giving).toBeNull();
  });

  it('sends no giving query for a game session or a practice session', async () => {
    const givingRow = {
      community_slug: 'lisbon-queer-hikers',
      community_name: 'Hikers',
    };
    const gameLoad = buildService(
      loadResponder({ session: [gameSessionRow({})], giving: [givingRow] }),
    );
    const practiceLoad = buildService(
      loadResponder({
        session: [sessionRow({ is_practice: true })],
        giving: [givingRow],
      }),
    );

    const gameState = await gameLoad.service.loadLiveState(SESSION_ID, RANDOM);
    const practiceState = await practiceLoad.service.loadLiveState(
      SESSION_ID,
      RANDOM,
    );

    expect(gameState?.giving).toBeNull();
    expect(practiceState?.giving).toBeNull();
    expect(practiceState?.isPractice).toBe(true);
    for (const recordedQueries of [
      gameLoad.recordedQueries,
      practiceLoad.recordedQueries,
    ]) {
      expect(
        recordedQueries.some((query) =>
          query.sql.includes('FROM "events" "event"'),
        ),
      ).toBe(false);
    }
  });
});

describe('QuizshowPersistenceService answer write coalescing', () => {
  let loggerErrorSpy: jest.SpyInstance;
  const coalesceMs = QUIZSHOW_LIMITS.answerWriteCoalesceMs;

  beforeEach(() => {
    jest.useFakeTimers();
    loggerErrorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function bufferedAnswer(
    answerId: string,
    playerId: string,
    text = 'Ana Banana',
  ): QuizshowLiveAnswer {
    return {
      answerId,
      playerId,
      questionId: 'question-type',
      phaseId: '4',
      payload: { type: 'type_answer', text },
      receivedAt: 21_000,
      elapsedMs: 1_000,
      isCorrect: null,
      correctPositions: null,
      pointsAwarded: 0,
      streakBonus: 0,
      voteOptionId: null,
      hiddenAt: null,
    };
  }

  function bufferedVote(
    voterPlayerId: string,
    answerId: string,
  ): QuizshowLiveVote {
    return {
      voterPlayerId,
      questionId: 'question-lie',
      optionId: 'option-1',
      answerId,
      createdAt: 40_000,
    };
  }

  function sqlHeads(recordedQueries: readonly RecordedQuery[]): string[] {
    return recordedQueries.map(
      (query) => query.sql.split('(')[0]?.split('SET')[0]?.trim() ?? '',
    );
  }

  it('writes three answer batches inside the window as one insert with three rows', async () => {
    const { service, dataSource, recordedQueries } = buildService();
    const state = lobbyState();
    const firstAnswer = bufferedAnswer('answer-ana', 'player-ana');

    service.enqueue(state, { type: 'insert_answer', answer: firstAnswer });
    await jest.advanceTimersByTimeAsync(50);
    service.enqueue(state, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-bea', 'player-bea'),
    });
    await jest.advanceTimersByTimeAsync(50);
    service.enqueue(state, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-caz', 'player-caz'),
    });
    // The rows are copies: scoring the live answer later leaves the write as sent.
    firstAnswer.isCorrect = true;
    await jest.advanceTimersByTimeAsync(coalesceMs - 101);
    expect(recordedQueries).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1);
    await service.flush(SESSION_ID);

    expect(recordedQueries).toHaveLength(1);
    expect(dataSource.transaction).not.toHaveBeenCalled();
    const [answerInsert] = recordedQueries;
    expect(answerInsert?.sql).toContain('INSERT INTO "quizshow_answers"');
    expect(answerInsert?.sql).toContain(
      'SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::jsonb[], $6::timestamptz[], $7::integer[], $8::boolean[], $9::integer[], $10::uuid[], $11::timestamptz[])',
    );
    expect(answerInsert?.params).toEqual([
      ['answer-ana', 'answer-bea', 'answer-caz'],
      [SESSION_ID, SESSION_ID, SESSION_ID],
      ['question-type', 'question-type', 'question-type'],
      ['player-ana', 'player-bea', 'player-caz'],
      Array.from({ length: 3 }, () =>
        JSON.stringify({ type: 'type_answer', text: 'Ana Banana' }),
      ),
      Array.from({ length: 3 }, () => new Date(21_000)),
      [1_000, 1_000, 1_000],
      [null, null, null],
      [0, 0, 0],
      [null, null, null],
      [null, null, null],
    ]);
  });

  it('writes answers and votes of one window in one transaction, answers first', async () => {
    const { service, dataSource, recordedQueries } = buildService();
    const state = lobbyState();

    service.enqueueBatch(state, [
      {
        type: 'insert_answer',
        answer: bufferedAnswer('answer-ana', 'player-ana'),
      },
      { type: 'insert_vote', vote: bufferedVote('player-bea', 'answer-ana') },
    ]);
    await jest.advanceTimersByTimeAsync(coalesceMs);
    await service.flush(SESSION_ID);

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(sqlHeads(recordedQueries)).toEqual([
      'INSERT INTO "quizshow_answers"',
      'INSERT INTO "quizshow_votes"',
    ]);
    expect(
      recordedQueries.every((query) => query.transactionNumber === 1),
    ).toBe(true);
    expect(recordedQueries[1]?.sql).toContain(
      'SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::timestamptz[])',
    );
    expect(recordedQueries[1]?.params).toEqual([
      [SESSION_ID],
      ['question-lie'],
      ['player-bea'],
      ['answer-ana'],
      [new Date(40_000)],
    ]);
  });

  it('writes buffered answers before a later scoring batch', async () => {
    const { service, recordedQueries } = buildService();
    const state = lobbyState();
    state.status = 'running';

    service.enqueue(state, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-ana', 'player-ana'),
    });
    service.enqueueBatch(state, [
      {
        type: 'save_scoring',
        questionId: 'question-type',
        answers: [
          { answerId: 'answer-ana', isCorrect: true, pointsAwarded: 1_100 },
        ],
        players: [{ playerId: 'player-ana', score: 1_100, streak: 1 }],
        teams: [],
      },
      { type: 'checkpoint' },
    ]);
    await service.flush(SESSION_ID);

    expect(sqlHeads(recordedQueries)).toEqual([
      'INSERT INTO "quizshow_answers"',
      'UPDATE "quizshow_answers" "answer"',
      'UPDATE "quizshow_players" "player"',
      'UPDATE "quizshow_sessions"',
    ]);
    // The scoring batch moved the buffer into the queue and cleared its timer.
    expect(jest.getTimerCount()).toBe(0);
  });

  it('flush writes the buffer without waiting for the timer', async () => {
    const { service, recordedQueries } = buildService();
    const state = lobbyState();

    service.enqueue(state, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-ana', 'player-ana'),
    });
    expect(jest.getTimerCount()).toBe(1);
    await service.flush(SESSION_ID);

    expect(sqlHeads(recordedQueries)).toEqual([
      'INSERT INTO "quizshow_answers"',
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('flushAll writes the buffers of two sessions', async () => {
    const { service, recordedQueries } = buildService();
    const firstState = lobbyState();
    const secondState = lobbyState();
    secondState.sessionId = 'session-2';

    service.enqueue(firstState, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-ana', 'player-ana'),
    });
    service.enqueue(secondState, {
      type: 'insert_vote',
      vote: bufferedVote('player-bea', 'answer-caz'),
    });
    await service.flushAll();

    expect(recordedQueries).toHaveLength(2);
    expect(
      recordedQueries.map((query) => [
        query.sql.split('(')[0]?.trim(),
        (
          query.params[query.sql.includes('quizshow_votes') ? 0 : 1] as string[]
        )[0],
      ]),
    ).toEqual([
      ['INSERT INTO "quizshow_answers"', SESSION_ID],
      ['INSERT INTO "quizshow_votes"', 'session-2'],
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('logs a failed coalesced write with its row counts and no text, then writes each batch alone', async () => {
    const leakingMessage = 'duplicate answer Ana Banana';
    let answerInsertCount = 0;
    const { service, recordedQueries } = buildService((sql, params) => {
      if (sql.includes('INSERT INTO "quizshow_answers"')) {
        answerInsertCount += 1;
        const answerIds = params[0] as string[];
        if (answerIds.includes('answer-bad')) {
          throw Object.assign(new Error(leakingMessage), {
            code: '23505',
            detail: leakingMessage,
          });
        }
      }
      return [];
    });
    const state = lobbyState();

    service.enqueue(state, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-ana', 'player-ana'),
    });
    service.enqueue(state, {
      type: 'insert_answer',
      answer: bufferedAnswer('answer-bad', 'player-bea'),
    });
    service.enqueueBatch(state, [
      {
        type: 'insert_answer',
        answer: bufferedAnswer('answer-caz', 'player-caz'),
      },
      { type: 'insert_vote', vote: bufferedVote('player-caz', 'answer-ana') },
    ]);
    await service.flush(SESSION_ID);

    expect(loggerErrorSpy.mock.calls).toEqual([
      [
        'Pulse Live write insert_answer+insert_vote failed for session session-1 (23505) with 3 answers and 1 votes in 3 batches',
      ],
      ['Pulse Live write insert_answer failed for session session-1 (23505)'],
    ]);
    const loggedText = JSON.stringify(loggerErrorSpy.mock.calls);
    expect(loggedText).not.toContain('Ana Banana');
    expect(loggedText).not.toContain('answer-');
    // One coalesced try, then each of the three batches on its own.
    expect(answerInsertCount).toBe(4);
    const landedAnswerIds = recordedQueries
      .filter(
        (query) =>
          query.sql.includes('INSERT INTO "quizshow_answers"') &&
          !(query.params[0] as string[]).includes('answer-bad'),
      )
      .map((query) => query.params[0]);
    expect(landedAnswerIds).toEqual([['answer-ana'], ['answer-caz']]);
    expect(sqlHeads(recordedQueries).at(-1)).toBe(
      'INSERT INTO "quizshow_votes"',
    );
  });
});
