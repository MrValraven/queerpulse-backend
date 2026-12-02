import {
  pushSafeCutExcerpt,
  pushSafeMessageText,
  textWithoutEveryStudioShareLink,
} from './push-text-redaction';

const ORIGINS = ['https://queerpulse.test'];
const TRACK_ID = '0f8a3c2e-5b1d-4e6f-9a7b-1c2d3e4f5a6b';
const TRACK_URL = `https://queerpulse.test/studio/track?id=${TRACK_ID}`;
const FILM_URL = 'https://queerpulse.test/cinema/films/night-swim';
const PREVIEW_URL = 'https://queerpulse.test/studio/preview/s3cretT0ken';

describe('pushSafeMessageText (SEC-119, SEC-121)', () => {
  it('takes every Studio share, film and preview link out', () => {
    expect(
      pushSafeMessageText(
        `a ${TRACK_URL} b ${FILM_URL} c ${PREVIEW_URL} d /cinema/films/second-film e`,
        ORIGINS,
      ),
    ).toBe('a b c d e');
  });

  it('answers empty when only links were there', () => {
    expect(pushSafeMessageText(`${FILM_URL} ${PREVIEW_URL}`, ORIGINS)).toBe('');
  });

  it('leaves plain text and links on other hosts as they are', () => {
    const text = 'see https://elsewhere.test/cinema/films/night-swim';
    expect(pushSafeMessageText(text, ORIGINS)).toBe(text);
  });
});

describe('textWithoutEveryStudioShareLink', () => {
  it('takes two Studio share links out', () => {
    expect(
      textWithoutEveryStudioShareLink(
        `${TRACK_URL} and /studio/album?id=${TRACK_ID}`,
        ORIGINS,
      ),
    ).toBe('and');
  });
});

describe('pushSafeCutExcerpt (SEC-119, SEC-121)', () => {
  it('takes a whole film link out of an excerpt', () => {
    expect(pushSafeCutExcerpt(`new cut ${FILM_URL} out now`, ORIGINS)).toBe(
      'new cut out now',
    );
  });

  it('drops a film link the cut left half there at the tail', () => {
    expect(
      pushSafeCutExcerpt(
        'https://queerpulse.test/cinema/films/a-very-long-film-ti…',
        ORIGINS,
      ),
    ).toBe('');
  });

  it('keeps the words before a cut link and the ellipsis', () => {
    expect(
      pushSafeCutExcerpt(
        'watch (https://queerpulse.test/cinema/films/night-sw…',
        ORIGINS,
      ),
    ).toBe('watch…');
  });

  it('takes a preview link cut inside its token out whole', () => {
    expect(
      pushSafeCutExcerpt(
        'listen https://queerpulse.test/studio/preview/s3cr…',
        ORIGINS,
      ),
    ).toBe('listen');
  });

  it('keeps a cut link on another host', () => {
    const excerpt = 'see https://elsewhere.test/cinema/films/night-sw…';
    expect(pushSafeCutExcerpt(excerpt, ORIGINS)).toBe(excerpt);
  });

  it('keeps a Studio share link in a public excerpt', () => {
    const excerpt = `new single ${TRACK_URL}`;
    expect(pushSafeCutExcerpt(excerpt, ORIGINS)).toBe(excerpt);
  });
});
