import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import type { CinemaContentNote } from './entities/cinema-content-note.entity';
import type { CinemaOpenCall } from './entities/cinema-open-call.entity';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  EMPTY_CINEMA_PERSONA_FILMS,
  isFinishedPosition,
  toCinemaCaptionTrackRef,
  toCinemaContentNote,
  toCinemaOpenCall,
  toCinemaPersonaProfile,
  toCinemaPersonaRef,
  toCinemaTitleCard,
} from './cinema-response';

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'my-film',
    kind: TitleKind.Film,
    title: 'My Film',
    format: 'narrative',
    year: null,
    countries: [],
    spokenLanguages: [],
    moods: [],
    coverImageUrl: null,
    status: TitleStatus.Ready,
    durationSeconds: null,
    publishedAt: null,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    ...overrides,
  } as CinemaTitle;
}

function makeCall(overrides: Partial<CinemaOpenCall> = {}): CinemaOpenCall {
  return {
    id: 'call-1',
    slug: 'a-call',
    title: 'A call',
    callType: 'commission',
    brief: 'Brief',
    details: [{ label: 'Budget', value: 'Small' }],
    deadlineAt: new Date('2026-12-01T00:00:00Z'),
    status: 'published',
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    createdAt: new Date('2026-10-30T00:00:00Z'),
    ...overrides,
  } as CinemaOpenCall;
}

const personaRow = {
  id: 'persona-1',
  handle: 'ana',
  display_name: 'Ana',
  kind: 'filmmaker',
  avatar_url: 'https://cdn.example/ana.png',
  bio: 'Makes shorts',
  cover_url: null,
};

describe('cinema read mappers', () => {
  beforeEach(() => {
    setImageUrlBase('https://api.example');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('maps a card with the wire field names', () => {
    expect(
      toCinemaTitleCard(
        makeTitle({
          publishedAt: new Date('2026-11-01T00:00:00Z'),
          durationSeconds: 600,
        }),
        {
          directors: [{ name: 'Ana', persona: null }],
          captionLanguages: ['en', 'pt'],
          myProgress: { positionSeconds: 590 },
        },
      ),
    ).toEqual({
      id: 'title-1',
      slug: 'my-film',
      kind: 'film',
      title: 'My Film',
      format: 'narrative',
      year: null,
      countries: [],
      durationSeconds: 600,
      coverImageUrl: null,
      directors: [{ name: 'Ana', persona: null }],
      captionLanguages: ['en', 'pt'],
      moods: [],
      publishedAt: '2026-11-01T00:00:00.000Z',
      myProgress: { positionSeconds: 590, finished: true },
    });
  });

  it('reads a short as kind short and no progress as null', () => {
    const card = toCinemaTitleCard(
      makeTitle({
        kind: TitleKind.Short,
        publishedAt: new Date('2026-11-01T00:00:00Z'),
      }),
      { directors: [], captionLanguages: [], myProgress: null },
    );
    expect(card.kind).toBe('short');
    expect(card.myProgress).toBeNull();
  });

  it('treats an unknown duration as unfinished', () => {
    expect(isFinishedPosition(null, 9999)).toBe(false);
  });

  it('finishes at 97 percent of a known duration', () => {
    expect(isFinishedPosition(100, 96)).toBe(false);
    expect(isFinishedPosition(100, 97)).toBe(true);
  });

  it('reads an open call as open only before its deadline', () => {
    const now = new Date('2026-11-30T12:00:00Z');
    expect(
      toCinemaOpenCall(
        makeCall({ deadlineAt: new Date('2026-11-30T12:00:01Z') }),
        now,
      ).isOpen,
    ).toBe(true);
    expect(toCinemaOpenCall(makeCall({ deadlineAt: now }), now).isOpen).toBe(
      false,
    );
  });

  it('maps an open call with ISO dates', () => {
    expect(
      toCinemaOpenCall(makeCall(), new Date('2026-11-30T00:00:00Z')),
    ).toMatchObject({
      callType: 'commission',
      deadlineAt: '2026-12-01T00:00:00.000Z',
      publishedAt: '2026-11-01T00:00:00.000Z',
      details: [{ label: 'Budget', value: 'Small' }],
    });
  });

  it('names the persona from its display name', () => {
    expect(toCinemaPersonaRef(personaRow)).toEqual({
      id: 'persona-1',
      handle: 'ana',
      name: 'Ana',
      kind: 'filmmaker',
      avatarUrl: 'https://cdn.example/ana.png',
    });
  });

  it('never puts a city on a persona profile', () => {
    const profile = toCinemaPersonaProfile(personaRow);
    expect(profile.city).toBeNull();
    expect(profile.bio).toBe('Makes shorts');
  });

  it('selects the persona columns the row type reads', () => {
    expect(CINEMA_PERSONA_COLUMNS_SQL).toContain('"persona"."display_name"');
    expect(CINEMA_PERSONA_COLUMNS_SQL).toContain(
      '"persona"."kind"::text AS "kind"',
    );
  });

  it('maps a caption track and a content note to their wire shapes', () => {
    expect(
      toCinemaCaptionTrackRef({
        id: 'track-1',
        language: 'pt-BR',
        label: 'Portugues',
        isClosedCaptions: true,
      }),
    ).toEqual({
      id: 'track-1',
      language: 'pt-BR',
      label: 'Portugues',
      isClosedCaptions: true,
    });
    expect(
      toCinemaContentNote({
        id: 'note-1',
        titleId: 'title-1',
        topic: 'Violence',
        detail: null,
        startSeconds: 10,
        endSeconds: 20,
        position: 0,
      } as CinemaContentNote),
    ).toEqual({
      id: 'note-1',
      topic: 'Violence',
      detail: null,
      startSeconds: 10,
      endSeconds: 20,
      position: 0,
    });
  });
});

describe('EMPTY_CINEMA_PERSONA_FILMS', () => {
  it('freezes the empty persona films answer', () => {
    expect(EMPTY_CINEMA_PERSONA_FILMS).toEqual({
      films: [],
      filmmakerPagePath: null,
    });
    expect(Object.isFrozen(EMPTY_CINEMA_PERSONA_FILMS)).toBe(true);
  });
});
