import {
  findCinemaShareLinkMatch,
  isOwnOriginCinemaUrl,
  parseCinemaShareLink,
  postTextWithoutCinemaShareLink,
  textWithoutCinemaShareLink,
  textWithoutFirstCinemaShareLink,
} from './cinema-share-link';

const ORIGINS = ['https://queerpulse.com', 'https://www.queerpulse.com'];

describe('cinema share link', () => {
  it('reads a film link on an own origin', () => {
    expect(
      parseCinemaShareLink(
        'https://queerpulse.com/cinema/films/night-swim',
        ORIGINS,
      ),
    ).toEqual({
      kind: 'film',
      slug: 'night-swim',
      path: '/cinema/films/night-swim',
    });
  });

  it('reads a watch link, a query and a fragment as the film', () => {
    expect(
      parseCinemaShareLink('/cinema/films/night-swim/watch?t=30#top', ORIGINS)
        ?.path,
    ).toBe('/cinema/films/night-swim');
  });

  it.each([
    'https://queerpulse.com/cinema/filmmakers/ana',
    'https://queerpulse.com/cinema',
    'https://queerpulse.com/cinema/films/Night-Swim',
    'https://queerpulse.com/cinema/films/night-swim/',
    'https://other.example/cinema/films/night-swim',
    'https://someone@queerpulse.com/cinema/films/night-swim',
    `https://queerpulse.com/cinema/films/${'a'.repeat(81)}`,
  ])('keeps %s a plain link', (url) => {
    expect(parseCinemaShareLink(url, ORIGINS)).toBeNull();
  });

  it('accepts a slug of the longest allowed length', () => {
    expect(
      parseCinemaShareLink(
        `https://queerpulse.com/cinema/films/${'a'.repeat(80)}`,
        ORIGINS,
      )?.slug,
    ).toBe('a'.repeat(80));
  });

  it('finds the first film link that parses and trims closing punctuation', () => {
    const text =
      'see https://other.example/x and (https://queerpulse.com/cinema/films/night-swim).';
    expect(findCinemaShareLinkMatch(text, ORIGINS)).toMatchObject({
      url: 'https://queerpulse.com/cinema/films/night-swim',
      link: { slug: 'night-swim' },
    });
  });

  it('ignores a host typed without a scheme', () => {
    expect(
      findCinemaShareLinkMatch('example.com/cinema/films/a', ORIGINS),
    ).toBeNull();
  });

  it('takes the link out of a note', () => {
    const text = 'tonight https://queerpulse.com/cinema/films/night-swim';
    const match = findCinemaShareLinkMatch(text, ORIGINS)!;
    expect(textWithoutCinemaShareLink(text, match)).toBe('tonight');
  });

  it('reads a markdown film link as its label', () => {
    const text =
      'see [this one](https://queerpulse.com/cinema/films/night-swim) now';
    expect(
      postTextWithoutCinemaShareLink(
        text,
        findCinemaShareLinkMatch(text, ORIGINS)!,
      ),
    ).toBe('see this one now');
  });

  it('leaves text with no film link as it is', () => {
    expect(textWithoutFirstCinemaShareLink('hello there', ORIGINS)).toBe(
      'hello there',
    );
  });

  it('answers own-origin Cinema URLs, encoded spellings included', () => {
    expect(isOwnOriginCinemaUrl('https://queerpulse.com/cinema', ORIGINS)).toBe(
      true,
    );
    expect(
      isOwnOriginCinemaUrl('https://queerpulse.com/%63inema/films/a', ORIGINS),
    ).toBe(true);
    expect(
      isOwnOriginCinemaUrl('https://other.example/cinema/films/a', ORIGINS),
    ).toBe(false);
  });
});
