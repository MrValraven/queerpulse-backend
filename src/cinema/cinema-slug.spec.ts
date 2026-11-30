import {
  allocateCinemaSlug,
  cinemaSlugBase,
  isCinemaSlug,
} from './cinema-slug';

describe('cinema slug', () => {
  it('folds accents and falls back', () => {
    expect(cinemaSlugBase('Ação: Lisboa à Noite', 'film')).toBe(
      'acao-lisboa-a-noite',
    );
    expect(cinemaSlugBase('???', 'film')).toBe('film');
  });

  it('numbers collisions from 2 and keeps 80 characters', async () => {
    const taken = new Set(['night', 'night-2']);
    await expect(
      allocateCinemaSlug('night', async (candidate) => taken.has(candidate)),
    ).resolves.toBe('night-3');
    const longBase = 'a'.repeat(80);
    await expect(
      allocateCinemaSlug(longBase, async (candidate) => candidate === longBase),
    ).resolves.toBe(`${'a'.repeat(78)}-2`);
  });

  it('returns a free base untouched', async () => {
    await expect(allocateCinemaSlug('night', async () => false)).resolves.toBe(
      'night',
    );
  });

  it('validates slugs', () => {
    expect(isCinemaSlug('my-film-2')).toBe(true);
    expect(isCinemaSlug('My-Film')).toBe(false);
    expect(isCinemaSlug('a--b')).toBe(false);
    expect(isCinemaSlug('a'.repeat(81))).toBe(false);
  });
});
