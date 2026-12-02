import type { CinemaSubmission } from './entities/cinema-submission.entity';
import {
  SUBMISSION_JOIN_SQL,
  loadSubmissionJoins,
  toAdminCinemaSubmission,
  toAdminCinemaSubmissionRow,
  toCinemaSubmissionMine,
  toCinemaSubmissionVideo,
  toSubmissionJoinRow,
  type SubmissionJoinRow,
  type SubmissionJoinSqlRow,
} from './cinema-submission-response';

const CREATED_AT = new Date('2026-11-20T09:00:00.000Z');
const DECIDED_AT = new Date('2026-11-25T09:00:00.000Z');

function makeSubmission(
  overrides: Partial<CinemaSubmission> = {},
): CinemaSubmission {
  return {
    id: 'submission-1',
    submitterUserId: 'user-1',
    personaId: 'persona-1',
    openCallId: 'call-1',
    status: 'accepted',
    title: 'Night Swim',
    originalTitle: 'Nadar de Noite',
    directorName: 'Ana Souza',
    year: 2025,
    runtimeMinutes: 14,
    country: 'PT',
    language: 'pt',
    format: 'narrative',
    synopsis: 'Two friends and a lake.',
    statement: 'Why I made it.',
    contentNotes: [
      { topic: 'Strobing', detail: null, startSeconds: 12, endSeconds: 30 },
    ],
    captionAvailability: 'have',
    captionLanguages: ['pt'],
    posterKey: null,
    screenerUrl: 'https://vimeo.example/screener',
    notes: 'Password is on the first slide',
    rightsConfirmedAt: CREATED_AT,
    termsVersion: 'cinema-screening-2026-11',
    decidedById: 'staff-1',
    decidedAt: DECIDED_AT,
    decisionNote: 'We would love to show it.',
    createdTitleId: 'title-1',
    videoStatus: 'none',
    videoFailureReason: null,
    muxUploadId: null,
    muxAssetId: null,
    muxPlaybackId: null,
    replacedMuxAssetId: null,
    videoDurationSeconds: null,
    videoAspectRatio: null,
    videoLastEventAt: null,
    createdAt: CREATED_AT,
    updatedAt: DECIDED_AT,
    ...overrides,
  };
}

const JOIN: SubmissionJoinRow = {
  open_call_id: 'call-1',
  open_call_slug: 'winter-shorts',
  open_call_title: 'Winter shorts',
  persona: {
    id: 'persona-1',
    handle: 'ana',
    name: 'Ana',
    kind: 'filmmaker',
    avatarUrl: null,
  },
  submitter: {
    id: 'user-1',
    slug: 'ana-souza',
    displayName: 'Ana Souza',
    avatarUrl: null,
  },
  decided_by_name: 'Rui Staff',
  created_title_slug: 'night-swim',
  created_title_title: 'Night Swim',
};

describe('cinema submission mappers', () => {
  it('shows the submitter the decision note and the call', () => {
    expect(toCinemaSubmissionMine(makeSubmission(), JOIN)).toEqual({
      id: 'submission-1',
      status: 'accepted',
      title: 'Night Swim',
      format: 'narrative',
      posterUrl: null,
      openCall: { id: 'call-1', slug: 'winter-shorts', title: 'Winter shorts' },
      persona: JOIN.persona,
      createdAt: CREATED_AT.toISOString(),
      decidedAt: DECIDED_AT.toISOString(),
      decisionNote: 'We would love to show it.',
      video: {
        status: 'none',
        failureReason: null,
        durationSeconds: null,
        hasMovedToFilm: false,
      },
      hasScreenerLink: true,
    });
  });

  it('never puts the screener URL or notes on the member shape', () => {
    const keys = Object.keys(toCinemaSubmissionMine(makeSubmission(), JOIN));
    expect(keys).not.toEqual(expect.arrayContaining(['screenerUrl']));
    expect(keys).not.toEqual(expect.arrayContaining(['notes']));
  });

  it('reads an undecided submission without a call as nulls', () => {
    const mine = toCinemaSubmissionMine(
      makeSubmission({
        status: 'received',
        openCallId: null,
        decidedAt: null,
        decisionNote: null,
      }),
      {
        ...JOIN,
        open_call_id: null,
        open_call_slug: null,
        open_call_title: null,
      },
    );
    expect(mine.openCall).toBeNull();
    expect(mine.decidedAt).toBeNull();
    expect(mine.decisionNote).toBeNull();
  });

  it('gives staff the whole record', () => {
    const record = toAdminCinemaSubmission(makeSubmission(), JOIN);
    expect(record).toMatchObject({
      id: 'submission-1',
      directorName: 'Ana Souza',
      submitter: JOIN.submitter,
      persona: JOIN.persona,
      screenerUrl: 'https://vimeo.example/screener',
      notes: 'Password is on the first slide',
      rightsConfirmedAt: CREATED_AT.toISOString(),
      termsVersion: 'cinema-screening-2026-11',
      decidedBy: { id: 'staff-1', displayName: 'Rui Staff' },
      createdTitle: { id: 'title-1', slug: 'night-swim', title: 'Night Swim' },
      contentNotes: [
        { topic: 'Strobing', detail: null, startSeconds: 12, endSeconds: 30 },
      ],
    });
  });

  it('keeps the list row to the queue fields', () => {
    const keys = Object.keys(
      toAdminCinemaSubmissionRow(makeSubmission(), JOIN),
    );
    expect(keys).toEqual([
      'id',
      'status',
      'title',
      'directorName',
      'format',
      'submitter',
      'openCall',
      'createdAt',
      'decidedAt',
      'video',
      'hasScreenerLink',
    ]);
  });

  it('reports a file that moved to its film', () => {
    const video = toCinemaSubmissionVideo(
      makeSubmission({
        videoStatus: 'ready',
        muxAssetId: null,
        createdTitleId: 'title-1',
        videoDurationSeconds: 840,
      }),
    );
    expect(video).toEqual({
      status: 'ready',
      failureReason: null,
      durationSeconds: 840,
      hasMovedToFilm: true,
    });
  });

  it('shows a failure reason only while the file is failed', () => {
    expect(
      toCinemaSubmissionVideo(
        makeSubmission({
          videoStatus: 'failed',
          videoFailureReason: 'cinema_video_too_long',
        }),
      ).failureReason,
    ).toBe('cinema_video_too_long');
    expect(
      toCinemaSubmissionVideo(
        makeSubmission({
          videoStatus: 'awaiting_upload',
          videoFailureReason: 'cinema_video_too_long',
        }),
      ).failureReason,
    ).toBeNull();
  });

  it('hides the duration until the file is ready', () => {
    expect(
      toCinemaSubmissionVideo(
        makeSubmission({
          videoStatus: 'processing',
          videoDurationSeconds: 840,
        }),
      ).durationSeconds,
    ).toBeNull();
  });

  it('keeps screener links and Mux ids off the member shape', () => {
    const mine = toCinemaSubmissionMine(
      makeSubmission({
        muxAssetId: 'asset-1',
        muxUploadId: 'upload-1',
        muxPlaybackId: 'playback-1',
        videoStatus: 'ready',
      }),
      JOIN,
    );
    expect(mine).toMatchObject({
      hasScreenerLink: true,
      video: { status: 'ready' },
    });
    expect(JSON.stringify(mine)).not.toMatch(
      /asset-1|upload-1|playback-1|vimeo\.example/,
    );
  });

  it('answers a null screener link to staff when the filmmaker uploaded a file', () => {
    const detail = toAdminCinemaSubmission(
      makeSubmission({ screenerUrl: null }),
      JOIN,
    );
    expect(detail).toMatchObject({ screenerUrl: null, hasScreenerLink: false });
  });

  it('reads a submission nobody decided as having no decider and no draft title', () => {
    const record = toAdminCinemaSubmission(
      makeSubmission({
        status: 'received',
        decidedById: null,
        decidedAt: null,
        decisionNote: null,
        createdTitleId: null,
      }),
      {
        ...JOIN,
        decided_by_name: null,
        created_title_slug: null,
        created_title_title: null,
      },
    );
    expect(record.decidedBy).toBeNull();
    expect(record.createdTitle).toBeNull();
  });
});

describe('submission join rows', () => {
  const SQL_ROW: SubmissionJoinSqlRow = {
    submission_id: 'submission-1',
    open_call_id: null,
    open_call_slug: null,
    open_call_title: null,
    persona_id: 'persona-1',
    persona_handle: 'ana',
    persona_display_name: 'Ana',
    persona_kind: 'filmmaker',
    persona_avatar_url: null,
    submitter_id: 'user-1',
    submitter_slug: 'ana-souza',
    submitter_display_name: 'Ana Souza',
    submitter_avatar_url: null,
    decided_by_name: null,
    created_title_slug: null,
    created_title_title: null,
  };

  it('maps the flat persona columns to a persona ref', () => {
    expect(toSubmissionJoinRow(SQL_ROW).persona).toEqual({
      id: 'persona-1',
      handle: 'ana',
      name: 'Ana',
      kind: 'filmmaker',
      avatarUrl: null,
    });
  });

  it('reads a missing persona as null', () => {
    const join = toSubmissionJoinRow({
      ...SQL_ROW,
      persona_id: null,
      persona_handle: null,
      persona_display_name: null,
      persona_kind: null,
    });
    expect(join.persona).toBeNull();
  });

  it('keys the loaded joins by submission id and skips the query for no ids', async () => {
    const runner = { query: jest.fn().mockResolvedValue([SQL_ROW]) };
    const joins = await loadSubmissionJoins(runner, ['submission-1']);
    expect(runner.query).toHaveBeenCalledWith(SUBMISSION_JOIN_SQL, [
      ['submission-1'],
    ]);
    expect(joins.get('submission-1')?.submitter.slug).toBe('ana-souza');

    runner.query.mockClear();
    await expect(loadSubmissionJoins(runner, [])).resolves.toEqual(new Map());
    expect(runner.query).not.toHaveBeenCalled();
  });
});
